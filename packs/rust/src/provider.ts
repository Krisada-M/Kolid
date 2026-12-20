import { basename } from "node:path";
import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
} from "@kolid/kernel/graph-types";

function extractSqlTableRefs(sqlText: string): string[] {
  const tables = new Set<string>();
  const re = /\b(?:FROM|JOIN|INTO|UPDATE)\s+(?:[a-zA-Z_][\w]*\.)?["`]?([a-zA-Z_][\w]*)["`]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sqlText)) !== null) {
    if (m[1] !== undefined) tables.add(m[1].toLowerCase());
  }
  return [...tables];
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
    const sqlxRe = /sqlx::query!?\s*\(\s*r?#*"([^"]+)"/;
    const envVarRe = /env::var\s*\(\s*"([^"]+)"\s*\)/;

    let currentFnUri = `file://${ctx.relativePath}`;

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

      const sqlMatch = sqlxRe.exec(lineText);
      if (sqlMatch?.[1] !== undefined) {
        for (const table of extractSqlTableRefs(sqlMatch[1])) {
          edges.push({
            sourceUri: currentFnUri,
            targetUri: `sql://table/${table}`,
            kind: "reads_table",
            line: lineNo,
            provenance: "cross_boundary_exact",
            confidence: 0.95,
          });
        }
      }

      const envMatch = envVarRe.exec(lineText);
      if (envMatch?.[1] !== undefined) {
        edges.push({
          sourceUri: currentFnUri,
          targetUri: `env://${envMatch[1]}`,
          kind: "reads_env",
          line: lineNo,
          provenance: "cross_boundary_exact",
          confidence: 0.95,
        });
      }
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
}
