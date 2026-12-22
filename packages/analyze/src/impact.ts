import type { ImpactHop, ImpactResult, RiskLevel } from "@kolid/kernel/graph-types";
import type { UnifiedReadView } from "@kolid/store";

export interface ImpactOptions {
  maxDepth?: number | undefined;
  maxNodes?: number | undefined;
}

/**
 * In-memory Bounded Multi-Hop Reverse BFS over UnifiedReadView.
 * Never strips provenance/confidence and emits risk: "UNKNOWN" when
 * no confident upstream callers can be resolved (Honest Uncertainty Contract).
 */
export function computeReverseImpact(
  view: UnifiedReadView,
  targetUriOrName: string,
  options: ImpactOptions = {},
): ImpactResult {
  const maxDepth = options.maxDepth ?? 4;
  const maxNodes = options.maxNodes ?? 200;

  const matched = view.findNodesByExactName(targetUriOrName);
  // Overloads share one URI, so only distinct URIs make a name ambiguous.
  const definitions = [...new Map(matched.map((n) => [n.symbolUri, n])).values()];
  const seeds = definitions.length > 0 ? definitions.map((n) => n.symbolUri) : [targetUriOrName];
  const seedUri = seeds[0] ?? targetUriOrName;

  const visited = new Set<string>(seeds);
  const queue: Array<{ uri: string; depth: number }> = seeds.map((uri) => ({ uri, depth: 0 }));
  const hops: ImpactHop[] = [];
  let truncated = false;

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    if (current.depth >= maxDepth) continue;

    const incoming = view.getIncomingEdges(current.uri);
    // One caller can call the target on many lines; that is one hop, not many.
    const seen = new Set<string>();
    for (const edge of incoming) {
      // Where a contract was declared or dropped is its history, not something it affects.
      if (edge.kind === "defines" || edge.kind === "removes") continue;
      const key = `${edge.kind} ${edge.sourceUri}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (hops.length >= maxNodes) {
        truncated = true;
        break;
      }

      hops.push({
        depth: current.depth + 1,
        sourceUri: edge.sourceUri,
        targetUri: edge.targetUri,
        kind: edge.kind,
        filePath: edge.filePath,
        provenance: edge.provenance,
        confidence: edge.confidence,
      });

      if (!visited.has(edge.sourceUri)) {
        visited.add(edge.sourceUri);
        queue.push({ uri: edge.sourceUri, depth: current.depth + 1 });
      }
    }

    if (truncated) break;
  }

  let risk: RiskLevel;
  let riskNote: string | undefined;

  if (matched.length === 0 && hops.length === 0) {
    risk = "UNKNOWN";
    const near = [...new Set(view.findNodesByUriOrName(targetUriOrName, 5).map((n) => n.symbolUri))];
    riskNote =
      `NoConfidentMatch: symbol "${targetUriOrName}" was not resolved in the active graph.` +
      (near.length > 0 ? ` Similar symbols: ${near.join(", ")}` : "");
  } else if (hops.length === 0) {
    risk = "UNKNOWN";
    riskNote =
      "No static callers found; symbol may be invoked dynamically, via framework hooks, or across an unindexed boundary.";
  } else if (hops.some((h) => h.provenance === "cross_boundary_exact" || h.depth >= 3) || hops.length >= 10) {
    risk = "HIGH";
  } else if (hops.length >= 3) {
    risk = "MEDIUM";
  } else {
    risk = "LOW";
  }

  const ambiguous = definitions.length > 1;
  if (ambiguous) {
    const list = `"${targetUriOrName}" has ${definitions.length} definitions and hops cover all of them; pass one URI to narrow: ${seeds.join(", ")}`;
    riskNote = riskNote === undefined ? list : `${riskNote} ${list}`;
  }

  return {
    targetUri: ambiguous ? targetUriOrName : seedUri,
    risk,
    riskNote,
    ...(ambiguous
      ? { candidates: definitions.map(({ symbolUri, filePath, startLine }) => ({ symbolUri, filePath, startLine })) }
      : {}),
    hops,
    truncated,
    partial: truncated || risk === "UNKNOWN",
  };
}
