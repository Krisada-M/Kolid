import type { StoredNodeRow, UnifiedReadView } from "@kolid/store";

export interface RankedSymbol {
  scope: string;
  isTest: boolean;
  node: StoredNodeRow;
}

function inferScope(filePath: string): string {
  const parts = filePath.split("/");
  if (parts.length >= 2 && (parts[0] === "packages" || parts[0] === "packs" || parts[0] === "apps")) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0] ?? "root";
}

function isTestPath(filePath: string): boolean {
  return /(^|\/)(__tests__|tests|test)\/|(\.test\.|\.spec\.)/i.test(filePath);
}

/**
 * Monorepo Scope-Balanced Ranking:
 * Interleaves results across scopes (round-robin) so large packages do not drown
 * out smaller packages, while pushing test files after production symbols.
 */
export function exploreSymbols(
  view: UnifiedReadView,
  query: string,
  limit = 20,
): RankedSymbol[] {
  const raw = view.findNodesByUriOrName(query, limit * 4);
  const buckets = new Map<string, RankedSymbol[]>();

  for (const node of raw) {
    const scope = inferScope(node.filePath);
    const entry: RankedSymbol = {
      scope,
      isTest: isTestPath(node.filePath),
      node,
    };
    const list = buckets.get(scope);
    if (list !== undefined) {
      list.push(entry);
    } else {
      buckets.set(scope, [entry]);
    }
  }

  // Sort each bucket: production first, exact name match first
  for (const list of buckets.values()) {
    list.sort((a, b) => {
      if (a.isTest !== b.isTest) return a.isTest ? 1 : -1;
      const aExact = a.node.name === query ? 0 : 1;
      const bExact = b.node.name === query ? 0 : 1;
      return aExact - bExact;
    });
  }

  // Round-robin fuse across scopes
  const fused: RankedSymbol[] = [];
  const scopeKeys = [...buckets.keys()].sort();
  let round = 0;
  while (fused.length < limit) {
    let addedInRound = false;
    for (const scope of scopeKeys) {
      const list = buckets.get(scope);
      const item = list?.[round];
      if (item !== undefined) {
        fused.push(item);
        addedInRound = true;
        if (fused.length >= limit) break;
      }
    }
    if (!addedInRound) break;
    round++;
  }

  return fused;
}

/**
 * Produce a compact File API Skeleton (symbol signatures without bodies).
 */
export function formatFileSkeleton(view: UnifiedReadView, relativePath: string): string {
  const nodes = view.getNodesInFile(relativePath);
  if (nodes.length === 0) {
    return `# ${relativePath}\n(no symbols indexed)\n`;
  }
  const lines = [`# ${relativePath}`];
  for (const n of nodes) {
    lines.push(
      `- [${n.kind}] ${n.name} (L${n.startLine}-L${n.endLine}) <${n.symbolUri}> [${n.provenance}:${n.confidence.toFixed(2)}]`,
    );
  }
  return lines.join("\n") + "\n";
}
