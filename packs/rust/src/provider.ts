import { basename } from "node:path";
import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
} from "@kolid/kernel/graph-types";
import { dieselTables, mappedTableEdges } from "@kolid/pack-sql/orm";
import { looksLikeSql, queryEdges } from "@kolid/pack-sql/query";

interface Literal {
  value: string;
  line: number;
}

/** String literals outside comments, raw strings included. */
function stringLiterals(source: string): Literal[] {
  const out: Literal[] = [];
  const scanner = /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|\bb?r(#*)"([\s\S]*?)"\1|"((?:\\[\s\S]|[^"\\])*)"|'(?:\\.[^']*|[^'\\])'/g;
  let line = 1;
  let end = 0;
  for (const m of source.matchAll(scanner)) {
    line += source.slice(end, m.index).split("\n").length - 1;
    // `\` at a line end continues the literal; the newline stays so later lines keep their numbers.
    const value = m[2] ?? m[3]?.replace(/\\(\n)/g, "$1").replace(/\\(["\\])/g, "$1").replace(/\\[nrt]/g, " ");
    if (value !== undefined) out.push({ value, line });
    line += m[0].split("\n").length - 1;
    end = m.index + m[0].length;
  }
  return out;
}

export class RustDomainProvider implements DomainProvider {
  readonly id = "rust";
  readonly extensions = [".rs"] as const;
  readonly fileNames = ["Cargo.toml"] as const;

  canHandle(relativePath: string): boolean {
    return relativePath.endsWith(".rs") || basename(relativePath) === "Cargo.toml";
  }

  extract(ctx: DomainExtractContext): ExtractedFileResult {
    const nodes: CanonicalNode[] = [];
    const edges: CanonicalEdge[] = [];
    const lines = ctx.sourceText.replaceAll("\r\n", "\n").split("\n");

    if (basename(ctx.relativePath) === "Cargo.toml") {
      const nameMatch = /^\s*name\s*=\s*"([^"]+)"/m.exec(ctx.sourceText);
      if (nameMatch?.[1] !== undefined) {
        nodes.push({
          symbolUri: `crate://${nameMatch[1]}`,
          name: nameMatch[1],
          kind: "rust_crate",
          startLine: 1,
          endLine: 1,
          provenance: "ast_syntax",
          confidence: 1.0,
        });
      }
      return {
        relativePath: ctx.relativePath,
        domainId: this.id,
        parseStatus: "ok",
        nodes,
        edges,
        unresolvedRefs: [],
        objectMembers: [],
      };
    }

    const fnRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-zA-Z_][\w]*)/;
    const structRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([a-zA-Z_][\w]*)/;
    const traitRe = /^\s*(?:pub(?:\([^)]*\))?\s+)?trait\s+([a-zA-Z_][\w]*)/;
    const implForRe = /^\s*impl(?:<[^>]+>)?\s+([a-zA-Z_][\w:]*)\s+for\s+([a-zA-Z_][\w]*)/;
    const envVarRe = /env::var\s*\(\s*"([^"]+)"\s*\)(\s*\.\s*(?:unwrap|expect)\s*\()?/;

    let currentFnUri = `file://${ctx.relativePath}`;
    const owners: string[] = [];

    for (let i = 0; i < lines.length; i++) {
      const lineText = lines[i] ?? "";
      const lineNo = i + 1;

      const fnMatch = fnRe.exec(lineText);
      const structMatch = structRe.exec(lineText);
      const traitMatch = traitRe.exec(lineText);
      if (fnMatch?.[1] !== undefined) {
        const uri = `rust://${ctx.relativePath}#${fnMatch[1]}`;
        currentFnUri = uri;
        nodes.push({
          symbolUri: uri,
          name: fnMatch[1],
          kind: "function",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
      } else if (structMatch?.[1] !== undefined) {
        nodes.push({
          symbolUri: `rust://${ctx.relativePath}#${structMatch[1]}`,
          name: structMatch[1],
          kind: "struct",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
      } else if (traitMatch?.[1] !== undefined) {
        nodes.push({
          symbolUri: `rust://${ctx.relativePath}#${traitMatch[1]}`,
          name: traitMatch[1],
          kind: "trait",
          startLine: lineNo,
          endLine: lineNo,
          provenance: "ast_syntax",
          confidence: 0.95,
        });
      }

      owners[lineNo] = currentFnUri;
      const implMatch = implForRe.exec(lineText);
      if (implMatch?.[1] !== undefined && implMatch[2] !== undefined) {
        edges.push({
          sourceUri: `rust://${ctx.relativePath}#${implMatch[2]}`,
          targetUri: `rust://${ctx.relativePath}#${implMatch[1]}`,
          kind: "implements",
          line: lineNo,
          provenance: "ast_syntax",
          confidence: 0.9,
        });
      }

      const envMatch = envVarRe.exec(lineText);
      if (envMatch?.[1] !== undefined) {
        edges.push({
          sourceUri: currentFnUri,
          targetUri: `env://${envMatch[1]}`,
          kind: envMatch[2] === undefined ? "reads_env_optional" : "reads_env",
          line: lineNo,
          provenance: "cross_boundary_exact",
          confidence: 0.95,
        });
      }
    }

    for (const { value, line } of stringLiterals(lines.join("\n"))) {
      if (looksLikeSql(value, false)) edges.push(...queryEdges(value, { sourceUri: owners[line] ?? currentFnUri, line, confidence: 0.95 }));
    }

    edges.push(...dieselTables(lines.join("\n"), (_, line) => owners[line] ?? currentFnUri).flatMap(mappedTableEdges));

    return {
      relativePath: ctx.relativePath,
      domainId: this.id,
      parseStatus: "ok",
      nodes,
      edges,
      unresolvedRefs: [],
      objectMembers: [],
    };
  }
}
