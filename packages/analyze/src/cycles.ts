import type { UnifiedReadView } from "@kolid/store";

export interface DependencyCycle {
  nodes: string[];
}

/**
 * Tarjan's Strongly Connected Components (SCC) algorithm for detecting
 * architectural dependency cycles across modules/files.
 */
export function detectCycles(
  view: UnifiedReadView,
  edgeKind = "imports",
): DependencyCycle[] {
  const edges = view.getAllEdgesByKind(edgeKind);
  const adj = new Map<string, string[]>();
  const allNodes = new Set<string>();

  for (const e of edges) {
    allNodes.add(e.sourceUri);
    allNodes.add(e.targetUri);
    const list = adj.get(e.sourceUri);
    if (list !== undefined) {
      list.push(e.targetUri);
    } else {
      adj.set(e.sourceUri, [e.targetUri]);
    }
  }

  let index = 0;
  const stack: string[] = [];
  const onStack = new Set<string>();
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const cycles: DependencyCycle[] = [];

  function strongConnect(v: string): void {
    indices.set(v, index);
    lowlink.set(v, index);
    index++;
    stack.push(v);
    onStack.add(v);

    for (const w of adj.get(v) ?? []) {
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? index, lowlink.get(w) ?? index));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? index, indices.get(w) ?? index));
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop()!;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      if (scc.length > 1) {
        cycles.push({ nodes: scc.reverse() });
      }
    }
  }

  for (const node of allNodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }

  return cycles;
}
