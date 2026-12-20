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

  const matched = view.findNodesByUriOrName(targetUriOrName, 10);
  const seedUri = matched[0]?.symbolUri ?? targetUriOrName;

  const visited = new Set<string>([seedUri]);
  const queue: Array<{ uri: string; depth: number }> = [{ uri: seedUri, depth: 0 }];
  const hops: ImpactHop[] = [];
  let truncated = false;

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    if (current.depth >= maxDepth) continue;

    const incoming = view.getIncomingEdges(current.uri);
    for (const edge of incoming) {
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
    riskNote = `NoConfidentMatch: symbol "${targetUriOrName}" was not resolved in the active graph.`;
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

  return {
    targetUri: seedUri,
    risk,
    riskNote,
    hops,
    truncated,
    partial: truncated || risk === "UNKNOWN",
  };
}
