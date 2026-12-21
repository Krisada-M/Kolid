import { basename } from "node:path";
import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
} from "@kolid/kernel/graph-types";

type Token = { text: string; line: number; offset: number; value?: string };
type FunctionScope = { start: number; end: number; uri: string; sqlDb: boolean; osParam: boolean };

function decodeString(literal: string): string | undefined {
  if (literal.startsWith("`")) return literal.endsWith("`") ? literal.slice(1, -1) : undefined;
  if (!literal.endsWith('"')) return undefined;
  const text = literal.slice(1, -1);
  let value = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char !== "\\") {
      value += char;
      continue;
    }
    const escape = /^\\(?:[abfnrtv\\'"]|[0-7]{3}|x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8})/.exec(text.slice(i));
    if (escape === null) return undefined;
    const code = escape[0].slice(1);
    if (code.length === 1) {
      const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
      value += escapes[code] ?? code;
    } else {
      const point = code.startsWith("x") ? Number.parseInt(code.slice(1), 16)
        : code.startsWith("u") || code.startsWith("U") ? Number.parseInt(code.slice(1), 16)
          : Number.parseInt(code, 8);
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) return undefined;
      value += String.fromCodePoint(point);
    }
    i += escape[0].length - 1;
  }
  return value;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  const scanner = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|`[^`]*(?:`|$)|"(?:\\[\s\S]|[^"\\])*(?:"|$)|'(?:\\[\s\S]|[^'\\])*(?:'|$)|[a-zA-Z_][\w]*|[^\s]/g;
  let previousEnd = 0;
  let line = 1;
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(source)) !== null) {
    const text = match[0];
    line += (source.slice(previousEnd, match.index).match(/\n/g) ?? []).length;
    if (!text.startsWith("//") && !text.startsWith("/*") && !text.startsWith("'")) {
      const token: Token = { text, line, offset: match.index };
      if (text.startsWith('"') || text.startsWith("`")) {
        const value = decodeString(text);
        if (value !== undefined) token.value = value;
      } else {
        tokens.push(token);
      }
      if (token.value !== undefined) tokens.push(token);
    }
    line += (text.match(/\n/g) ?? []).length;
    previousEnd = scanner.lastIndex;
  }
  return tokens;
}

function closingToken(tokens: readonly Token[], open: number, left: string, right: string): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i]?.text === left) depth++;
    if (tokens[i]?.text === right && --depth === 0) return i;
  }
  return -1;
}

function sqlTables(sql: string): string[] {
  const tokens: string[] = [];
  const scanner = /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|'(?:''|[^'])*'|"(?:[^"]|"")*"|`[^`]*`|[a-zA-Z_]\w*|[().,;]/g;
  let match: RegExpExecArray | null;
  while ((match = scanner.exec(sql)) !== null) {
    const text = match[0];
    if (text.startsWith("--") || text.startsWith("/*") || text.startsWith("'")) continue;
    tokens.push(text.toLowerCase());
  }
  const closes = new Map<number, number>();
  const parents: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    parents[i] = stack.at(-1) ?? -1;
    if (tokens[i] === "(") stack.push(i);
    else if (tokens[i] === ")" && stack.length > 0) closes.set(stack.pop()!, i);
  }
  const aliases: { name: string; visibleFrom: number; end: number }[] = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] !== "with") continue;
    const parent = parents[i] ?? -1;
    let end = parent < 0 ? tokens.length : (closes.get(parent) ?? tokens.length);
    for (let j = i + 1; j < end; j++) {
      if (tokens[j] === ";" && parents[j] === parent) { end = j; break; }
    }
    const recursive = tokens[i + 1] === "recursive";
    let cursor = i + (recursive ? 2 : 1);
    while (cursor < end) {
      const name = sqlIdentifier(tokens[cursor]);
      if (name === undefined) break;
      cursor++;
      if (tokens[cursor] === "(") cursor = (closes.get(cursor) ?? end) + 1;
      if (tokens[cursor] !== "as") break;
      cursor++;
      if (tokens[cursor] === "not") cursor++;
      if (tokens[cursor] === "materialized") cursor++;
      const bodyEnd = closes.get(cursor);
      if (tokens[cursor] !== "(" || bodyEnd === undefined) break;
      aliases.push({ name, visibleFrom: recursive ? i : bodyEnd + 1, end });
      cursor = bodyEnd + 1;
      if (tokens[cursor] !== "," || parents[cursor] !== parent) break;
      cursor++;
    }
  }
  const tables = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const keyword = tokens[i];
    if (!["from", "join", "into", "update"].includes(keyword ?? "")) continue;
    if (keyword === "update" &&
      (tokens[i - 1] === "for" || tokens[i - 1] === "key" || tokens[i - 1] === "no" || tokens[i - 1] === "do")) continue;
    const first = sqlIdentifier(tokens[i + 1]);
    if (first === undefined) continue;
    const qualified = tokens[i + 2] === ".";
    const table = qualified ? sqlIdentifier(tokens[i + 3]) : first;
    if (table === undefined || ((keyword === "from" || keyword === "join") &&
        tokens[i + (qualified ? 4 : 2)] === "(")) continue;
    if (!qualified && aliases.some((alias) => alias.name === table && alias.visibleFrom <= i && i < alias.end)) continue;
    tables.add(table);
  }
  return [...tables];
}

function sqlIdentifier(token: string | undefined): string | undefined {
  const match = /^(?:([a-z_]\w*)|"([a-z_]\w*)"|`([a-z_]\w*)`)$/.exec(token ?? "");
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function sqlMember(
  tokens: readonly Token[], start: number, imports: ReadonlyMap<string, string>, names: RegExp,
): boolean {
  const qualifier = tokens[start]?.text;
  return qualifier !== undefined && imports.get(qualifier) === "database/sql" &&
    tokens[start + 1]?.text === "." && names.test(tokens[start + 2]?.text ?? "");
}

export class GoDomainProvider implements DomainProvider {
  readonly id = "go";
  readonly extensions = [".go"] as const;
  readonly fileNames = ["go.mod"] as const;

  canHandle(relativePath: string): boolean {
    return relativePath.endsWith(".go") || basename(relativePath) === "go.mod";
  }

  extract(ctx: DomainExtractContext): ExtractedFileResult {
    const nodes: CanonicalNode[] = [];
    const edges: CanonicalEdge[] = [];
    const result: ExtractedFileResult = {
      relativePath: ctx.relativePath,
      domainId: this.id,
      parseStatus: "ok",
      nodes,
      edges,
      unresolvedRefs: [],
      objectMembers: [],
    };
    if (basename(ctx.relativePath) === "go.mod") {
      const lines = ctx.sourceText.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const match = /^\s*module\s+(\S+)/.exec(lines[i] ?? "");
        if (match?.[1] === undefined) continue;
        const path = match[1].startsWith('"') ? decodeString(match[1]) : match[1];
        if (path !== undefined) nodes.push({
          symbolUri: `go-mod://${path}`, name: path, kind: "go_module",
          startLine: i + 1, endLine: i + 1, provenance: "ast_syntax", confidence: 1,
        });
        break;
      }
      return result;
    }

    const tokens = tokenize(ctx.sourceText);
    const scopes: FunctionScope[] = [];
    const importPaths = new Map<string, string>();
    const fileUri = `file://${ctx.relativePath}`;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === undefined) continue;
      if (token.text === "import") {
        const grouped = tokens[i + 1]?.text === "(";
        const start = i + (grouped ? 2 : 1);
        const end = grouped ? closingToken(tokens, i + 1, "(", ")") : tokens.length;
        for (let j = start; j < (grouped ? end : Math.min(start + 2, tokens.length)); j++) {
          const imported = tokens[j];
          if (imported?.value === undefined) continue;
          edges.push({
            sourceUri: fileUri, targetUri: `go-import://${imported.value}`, kind: "imports",
            line: imported.line, provenance: "ast_syntax", confidence: 1,
          });
          const before = tokens[j - 1];
          const alias = before?.text === "." || before?.text === "_" ? undefined
            : before !== undefined && before.text !== "import" &&
              /^[a-zA-Z_]\w*$/.test(before.text) && before.line === imported.line
              ? before.text : imported.value.split("/").at(-1);
          if (alias !== undefined) importPaths.set(alias, imported.value);
          if (!grouped) break;
        }
      }
      if (token.text === "type" && tokens[i + 1] !== undefined) {
        const grouped = tokens[i + 1]?.text === "(";
        const end = grouped ? closingToken(tokens, i + 1, "(", ")") : i + 2;
        for (let j = i + (grouped ? 2 : 1); j <= end && j < tokens.length; j++) {
          const name = tokens[j];
          if (name === undefined || !/^[a-zA-Z_]\w*$/.test(name.text)) continue;
          let kindIndex = j + 1;
          if (tokens[kindIndex]?.text === "[") kindIndex = closingToken(tokens, kindIndex, "[", "]") + 1;
          const kind = tokens[kindIndex]?.text;
          if (kind === "struct" || kind === "interface") {
            nodes.push({
              symbolUri: `go://${ctx.relativePath}#${name.text}`, name: name.text, kind,
              startLine: grouped ? name.line : token.line, endLine: name.line,
              provenance: "ast_syntax", confidence: 0.95,
            });
          }
          if (!grouped) break;
          if (tokens[kindIndex + 1]?.text === "{") j = closingToken(tokens, kindIndex + 1, "{", "}");
          else j = kindIndex;
          if (j < 0) break;
          while (j + 1 < end && tokens[j]?.text !== ";" && tokens[j + 1]?.line === tokens[j]?.line) j++;
        }
      }
      if (token.text !== "func") continue;
      let cursor = i + 1;
      let receiver: string | undefined;
      let receiverOs = false;
      if (tokens[cursor]?.text === "(") {
        const end = closingToken(tokens, cursor, "(", ")");
        if (end < 0) continue;
        receiverOs = tokens[cursor + 1]?.text === "os";
        for (let j = cursor + 1; j < end; j++) {
          const part = tokens[j];
          if (part?.text === "[") break;
          if (part !== undefined && /^[a-zA-Z_]\w*$/.test(part.text)) receiver = part.text;
        }
        cursor = end + 1;
      }
      const name = tokens[cursor];
      if (name === undefined || name.text === "func" || !/^[a-zA-Z_]\w*$/.test(name.text)) continue;
      cursor++;
      if (tokens[cursor]?.text === "[") cursor = closingToken(tokens, cursor, "[", "]") + 1;
      if (tokens[cursor]?.text !== "(") continue;
      const argsEnd = closingToken(tokens, cursor, "(", ")");
      if (argsEnd < 0) continue;
      let bodyStart = argsEnd + 1;
      while (bodyStart < tokens.length && tokens[bodyStart]?.text !== "{") {
        const next = tokens[bodyStart];
        if (next?.text === ";" ||
            (next !== undefined && next.line > (tokens[argsEnd]?.line ?? token.line) &&
              /^(?:func|type|var|const)$/.test(next.text))) break;
        bodyStart++;
      }
      const bodyEnd = tokens[bodyStart]?.text === "{" ? closingToken(tokens, bodyStart, "{", "}") : -1;
      const uri = `go://${ctx.relativePath}#${receiver === undefined ? name.text : `${receiver}.${name.text}`}`;
      nodes.push({
        symbolUri: uri, name: name.text, kind: receiver === undefined ? "function" : "method",
        startLine: token.line, endLine: (tokens[bodyEnd] ?? tokens[argsEnd])?.line ?? token.line,
        provenance: "ast_syntax", confidence: 0.95,
      });
      if (bodyEnd !== -1) {
        const args = tokens.slice(cursor + 1, argsEnd);
        const sqlDb = args.some((part, index) => part.text === "db" &&
          args[index + 1]?.text === "*" && sqlMember(args, index + 2, importPaths, /^(?:DB|Tx|Conn)$/));
        scopes.push({
          start: tokens[bodyStart]?.offset ?? 0, end: tokens[bodyEnd]?.offset ?? 0, uri,
          sqlDb, osParam: receiverOs || args.some((part, index) => part.text === "os" && args[index + 1]?.text !== "."),
        });
      }
    }

    let scopeIndex = 0;
    let active: FunctionScope | undefined;
    let osVisible = false;
    let sqlDb = false;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token === undefined) continue;
      while (scopeIndex < scopes.length && token.offset >= (scopes[scopeIndex]?.end ?? 0)) scopeIndex++;
      const candidate = scopes[scopeIndex];
      const scope = candidate !== undefined && token.offset >= candidate.start ? candidate : undefined;
      if (i === 0 || scope !== active) {
        active = scope;
        osVisible = importPaths.get("os") === "os" && !scope?.osParam;
        sqlDb = scope?.sqlDb === true;
      }
      if (token.text !== "os" && token.text !== "db") continue;
      const previous = tokens[i - 1]?.text;
      if (previous === ".") continue;
      const next = tokens[i + 1]?.text;
      if (scope !== undefined && next !== ".") {
        let end = i + 1;
        while (tokens[end]?.text === "," && /^[a-zA-Z_]\w*$/.test(tokens[end + 1]?.text ?? "")) end += 2;
        const shortDeclaration = tokens[end]?.text === ":" && tokens[end + 1]?.text === "=";
        const variable = previous === "var";
        if (variable || shortDeclaration || tokens[end]?.text === "=" ||
            previous === "const" || (previous === "(" && tokens[i - 2]?.text === "func")) {
          if (token.text === "os") osVisible = false;
          else sqlDb = (variable && next === "*" && sqlMember(tokens, i + 2, importPaths, /^(?:DB|Tx|Conn)$/)) ||
            (shortDeclaration && sqlMember(tokens, end + 2, importPaths, /^(?:Open|OpenDB)$/) &&
              tokens[end + 5]?.text === "(");
        }
      }

      if (next !== "." || tokens[i + 3]?.text !== "(") continue;
      const sourceUri = scope?.uri ?? fileUri;
      const method = tokens[i + 2]?.text;
      if (token.text === "os" && osVisible && method === "Getenv") {
        const key = tokens[i + 4];
        const end = tokens[i + 5]?.text === "," ? i + 6 : i + 5;
        if (key?.value !== undefined && tokens[end]?.text === ")") edges.push({
          sourceUri, targetUri: `env://${key.value}`, kind: "reads_env",
          line: token.line, provenance: "cross_boundary_exact", confidence: 0.95,
        });
        continue;
      }
      if (token.text !== "db" || !sqlDb || method === undefined ||
          !/^(?:Query(?:Row)?|Exec)(?:Context)?$/.test(method)) continue;
      let argument = i + 4;
      if (method.endsWith("Context")) {
        let depth = 0;
        for (; argument < tokens.length; argument++) {
          const text = tokens[argument]?.text;
          if (text === "(" || text === "[" || text === "{") depth++;
          if (text === ")" || text === "]" || text === "}") {
            if (depth === 0) break;
            depth--;
          }
          if (text === "," && depth === 0) { argument++; break; }
        }
      }
      const sql = tokens[argument]?.value;
      if (sql === undefined || ![",", ")"].includes(tokens[argument + 1]?.text ?? "")) continue;
      for (const table of sqlTables(sql)) edges.push({
        sourceUri, targetUri: `sql://table/${table}`, kind: "reads_table",
        line: token.line, provenance: "cross_boundary_exact", confidence: 0.95,
      });
    }
    return result;
  }
}
