import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
  UnresolvedRefInput,
} from "@kolid/kernel/graph-types";
import { loadTsPathAliases, resolveTsImportPath } from "./tsconfig-paths.js";

const TS_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx"] as const;

interface ParsedImport {
  localName: string;
  importedName: string;
  specifier: string;
  resolvedFile?: string | undefined;
  line: number;
}

function makeFileUri(relPath: string): string {
  return `file://${relPath}`;
}

function makeSymbolUri(relPath: string, name: string): string {
  return `ts://${relPath}#${name}`;
}

function extractSqlTableRefsFromLiteral(sqlText: string): string[] {
  const tables = new Set<string>();
  const re = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\s+(?:[a-zA-Z_][a-zA-Z0-9_]*\.)?["`]?([a-zA-Z_][a-zA-Z0-9_]*)["`]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sqlText)) !== null) {
    const tbl = m[1];
    if (tbl !== undefined) tables.add(tbl.toLowerCase());
  }
  return [...tables];
}

export class TsDomainProvider implements DomainProvider {
  readonly id = "ts";
  readonly extensions = TS_EXTS;

  canHandle(relativePath: string): boolean {
    return TS_EXTS.some((ext) => relativePath.endsWith(ext));
  }

  extract(ctx: DomainExtractContext): ExtractedFileResult {
    const aliases = loadTsPathAliases(ctx.repoRoot);
    const lines = ctx.sourceText.replaceAll("\r\n", "\n").split("\n");

    const nodes: CanonicalNode[] = [];
    const edges: CanonicalEdge[] = [];
    const unresolvedRefs: UnresolvedRefInput[] = [];
    const fileUri = makeFileUri(ctx.relativePath);

    // 1. Parse explicit imports (prevents duplicate-name collision & unimported false links)
    const importsByLocal = new Map<string, ParsedImport>();
    const importRegex = /^\s*import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+["']([^"']+)["']/;
    const defaultImportRegex = /^\s*import\s+([A-Za-z_$][\w$]*)\s+from\s+["']([^"']+)["']/;

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      const lineNo = i + 1;

      const namedMatch = importRegex.exec(lineText);
      if (namedMatch !== null) {
        const specifiersRaw = namedMatch[1] ?? "";
        const moduleSpec = namedMatch[2] ?? "";
        const resolvedFile = resolveTsImportPath(ctx.repoRoot, ctx.relativePath, moduleSpec, aliases);

        if (resolvedFile !== undefined) {
          edges.push({
            sourceUri: fileUri,
            targetUri: makeFileUri(resolvedFile),
            kind: "imports",
            line: lineNo,
            provenance: "ast_syntax",
            confidence: 0.95,
          });
        }

        for (const part of specifiersRaw.split(",")) {
          const cleaned = part.trim().replace(/^type\s+/, "");
          if (cleaned.length === 0) continue;
          const [importedRaw, aliasRaw] = cleaned.split(/\s+as\s+/);
          const importedName = (importedRaw ?? "").trim();
          const localName = (aliasRaw ?? importedName).trim();
          if (localName.length === 0) continue;
          importsByLocal.set(localName, {
            localName,
            importedName,
            specifier: moduleSpec,
            resolvedFile,
            line: lineNo,
          });
        }
        continue;
      }

      const defMatch = defaultImportRegex.exec(lineText);
      if (defMatch !== null) {
        const localName = defMatch[1] ?? "";
        const moduleSpec = defMatch[2] ?? "";
        const resolvedFile = resolveTsImportPath(ctx.repoRoot, ctx.relativePath, moduleSpec, aliases);
        if (resolvedFile !== undefined) {
          edges.push({
            sourceUri: fileUri,
            targetUri: makeFileUri(resolvedFile),
            kind: "imports",
            line: lineNo,
            provenance: "ast_syntax",
            confidence: 0.95,
          });
        }
        importsByLocal.set(localName, {
          localName,
          importedName: localName,
          specifier: moduleSpec,
          resolvedFile,
          line: lineNo,
        });
      }
    }

    // 2. Extract declarations (functions, classes, exported const arrow fns)
    const localDecls = new Set<string>();
    const declScopes: Array<{ name: string; uri: string; startLine: number }> = [];
    const fnDeclRegex = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/;
    const classDeclRegex = /^\s*(?:export\s+)?(?:default\s+)?class\s+([A-Za-z_$][\w$]*)/;
    const constFnRegex = /^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/;

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      const lineNo = i + 1;

      const fnMatch = fnDeclRegex.exec(lineText);
      if (fnMatch?.[1] !== undefined) {
        const name = fnMatch[1];
        const uri = makeSymbolUri(ctx.relativePath, name);
        localDecls.add(name);
        declScopes.push({ name, uri, startLine: lineNo });
        nodes.push({
          symbolUri: uri,
          name,
          kind: "function",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
        continue;
      }

      const clsMatch = classDeclRegex.exec(lineText);
      if (clsMatch?.[1] !== undefined) {
        const name = clsMatch[1];
        const uri = makeSymbolUri(ctx.relativePath, name);
        localDecls.add(name);
        declScopes.push({ name, uri, startLine: lineNo });
        nodes.push({
          symbolUri: uri,
          name,
          kind: "class",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
        continue;
      }

      const constMatch = constFnRegex.exec(lineText);
      if (constMatch?.[1] !== undefined) {
        const name = constMatch[1];
        const uri = makeSymbolUri(ctx.relativePath, name);
        localDecls.add(name);
        declScopes.push({ name, uri, startLine: lineNo });
        nodes.push({
          symbolUri: uri,
          name,
          kind: "function",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.9,
        });
      }
    }

    // 3. Extract calls scoped strictly to explicit imports or local declarations
    const KEYWORDS = new Set([
      "if", "for", "while", "switch", "catch", "return", "new", "typeof", "function", "import", "await",
    ]);
    const callRegex = /\b([A-Za-z_$][\w$]*)\s*\(/g;

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      const lineNo = i + 1;
      if (/^\s*(import|export\s+(?:async\s+)?function|function|class)\b/.test(lineText)) continue;

      let enclosingUri = fileUri;
      for (const scope of declScopes) {
        if (scope.startLine <= lineNo) {
          enclosingUri = scope.uri;
        }
      }

      let m: RegExpExecArray | null;
      callRegex.lastIndex = 0;
      while ((m = callRegex.exec(lineText)) !== null) {
        const callee = m[1];
        if (callee === undefined || KEYWORDS.has(callee)) continue;

        const imp = importsByLocal.get(callee);
        if (imp !== undefined) {
          if (imp.resolvedFile !== undefined) {
            edges.push({
              sourceUri: enclosingUri,
              targetUri: makeSymbolUri(imp.resolvedFile, imp.importedName),
              kind: "calls",
              line: lineNo,
              col: m.index + 1,
              provenance: "ast_syntax",
              confidence: 0.9,
            });
          } else {
            // Imported module file does not exist yet -> record for retry when added
            unresolvedRefs.push({
              sourceUri: enclosingUri,
              targetName: `${imp.specifier}#${imp.importedName}`,
              nameTail: imp.importedName,
              line: lineNo,
              col: m.index + 1,
            });
          }
        } else if (localDecls.has(callee) && makeSymbolUri(ctx.relativePath, callee) !== enclosingUri) {
          edges.push({
            sourceUri: enclosingUri,
            targetUri: makeSymbolUri(ctx.relativePath, callee),
            kind: "calls",
            line: lineNo,
            col: m.index + 1,
            provenance: "ast_syntax",
            confidence: 0.9,
          });
        }
        // Notice: unimported unknown calls are intentionally NOT guessed across files!
      }


      // 4b. Declarative Drizzle ORM pgTable("table_name", ...) -> cross_boundary_exact
      const drizzleMatch = /\bpgTable\s*\(\s*["']([a-zA-Z_][\w]*)["']/.exec(lineText);
      if (drizzleMatch?.[1] !== undefined) {
        edges.push({
          sourceUri: enclosingUri,
          targetUri: `sql://table/${drizzleMatch[1].toLowerCase()}`,
          kind: "maps_to_table",
          line: lineNo,
          provenance: "cross_boundary_exact",
          confidence: 0.95,
        });
      }

      // 4. Cross-Boundary TS -> SQL (deterministic raw SQL template / query literal)
      const sqlTagMatch = /(?:sql\s*`|\.query\s*\(\s*["'`])([^"'`]+)/i.exec(lineText);
      if (sqlTagMatch?.[1] !== undefined) {
        for (const table of extractSqlTableRefsFromLiteral(sqlTagMatch[1])) {
          edges.push({
            sourceUri: enclosingUri,
            targetUri: `sql://table/${table}`,
            kind: "reads_table",
            line: lineNo,
            provenance: "cross_boundary_exact",
            confidence: 0.92,
          });
        }
      }
    }

    return {
      relativePath: ctx.relativePath,
      domainId: this.id,
      parseStatus: "ok",
      nodes,
      edges,
      unresolvedRefs,
      objectMembers: [],
    };
  }
}
