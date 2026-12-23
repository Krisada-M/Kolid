import type { CanonicalEdge, CanonicalNode } from "@kolid/kernel/graph-types";
import type { Syn } from "./tree.js";

/** Collects the symbols and links of one file. */
export class Emitter {
  readonly nodes: CanonicalNode[] = [];
  readonly edges: CanonicalEdge[] = [];
  private readonly spans: Array<{ uri: string; start: number; end: number }> = [];
  private readonly seen = new Set<string>();

  constructor(readonly fileUri: string) {}

  node(symbolUri: string, name: string, kind: string, n: Pick<Syn, "line" | "endLine">): void {
    this.spans.push({ uri: symbolUri, start: n.line, end: n.endLine });
    if (this.seen.has(symbolUri)) return;
    this.seen.add(symbolUri);
    this.nodes.push({ symbolUri, name, kind, startLine: n.line, endLine: n.endLine, provenance: "ast_syntax", confidence: 0.95 });
  }

  edge(sourceUri: string, targetUri: string, kind: string, at: { line: number; col?: number }, confidence = 0.9): void {
    this.edges.push({ sourceUri, targetUri, kind, line: at.line, col: at.col, provenance: "ast_syntax", confidence });
  }

  /** The smallest symbol around a line. */
  ownerAt(line: number): string {
    let best = { uri: this.fileUri, size: Number.POSITIVE_INFINITY };
    for (const s of this.spans) if (s.start <= line && line <= s.end && s.end - s.start < best.size) best = { uri: s.uri, size: s.end - s.start };
    return best.uri;
  }
}
