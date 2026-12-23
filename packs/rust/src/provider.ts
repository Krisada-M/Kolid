import { basename } from "node:path";
import type {
  CanonicalEdge,
  CanonicalNode,
  DomainExtractContext,
  DomainProvider,
  ExtractedFileResult,
  RepoFiles,
} from "@kolid/kernel/graph-types";
import { dieselTables, mappedTableEdges } from "@kolid/pack-sql/orm";
import { looksLikeSql, queryEdges } from "@kolid/pack-sql/query";
import { diskFiles, loadGrammars } from "@kolid/syntax";
import { Crates } from "./crate.js";
import { linkRustFile } from "./links.js";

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
  private readonly sets = new WeakMap<RepoFiles, Crates>();

  canHandle(relativePath: string): boolean {
    return relativePath.endsWith(".rs") || basename(relativePath) === "Cargo.toml";
  }

  async extract(ctx: DomainExtractContext): Promise<ExtractedFileResult> {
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

    await loadGrammars("rust");
    const files = ctx.files ?? diskFiles(ctx.repoRoot);
    let crates = this.sets.get(files);
    if (crates === undefined) this.sets.set(files, (crates = new Crates(files)));
    const linked = linkRustFile(ctx.relativePath, lines.join("\n"), crates);
    nodes.push(...linked.nodes);
    edges.push(...linked.edges);

    const envVarRe = /env(?:::var(?:_os)?\s*\(|!\s*\()\s*"([^"]+)"\s*\)(\s*\.\s*(?:unwrap|expect)\s*\()?/g;
    lines.forEach((text, i) => {
      if (/^\s*\/\//.test(text)) return;
      for (const m of text.matchAll(envVarRe)) {
        // `env!` fails the build when the variable is missing.
        const needed = m[2] !== undefined || m[0].startsWith("env!");
        edges.push({
          sourceUri: linked.out.ownerAt(i + 1),
          targetUri: `env://${m[1] as string}`,
          kind: needed ? "reads_env" : "reads_env_optional",
          line: i + 1,
          provenance: "cross_boundary_exact",
          confidence: 0.95,
        });
      }
    });

    for (const { value, line } of stringLiterals(lines.join("\n"))) {
      if (looksLikeSql(value, false)) edges.push(...queryEdges(value, { sourceUri: linked.out.ownerAt(line), line, confidence: 0.95 }));
    }

    edges.push(...dieselTables(lines.join("\n"), (_, line) => linked.out.ownerAt(line)).flatMap(mappedTableEdges));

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
