import type { ImpactHop, ImpactResult, RiskLevel } from "@kolid/kernel/graph-types";
import type { Mention, StoredNodeRow, UnifiedReadView } from "@kolid/store";
import { isCodeSymbol, isTestPath, nameUses, wordOf } from "./unlinked.js";

export interface ImpactOptions {
  maxDepth?: number | undefined;
  maxNodes?: number | undefined;
  /** Lines that hold a word, asked only when a symbol has no linked callers. Undefined when they cannot be searched. */
  mentions?: ((word: string) => readonly Mention[] | undefined) | undefined;
}

/** With more uses than this, a name that several symbols share says nothing about one of them. */
const MAX_SHARED_USES = 10;
const CONSTRUCTOR = /^(?:constructor|__init__|__new__)$/;
const STARTED_BY_RUNTIME = /^(?:main|init)$/;

/**
 * In-memory Bounded Multi-Hop Reverse BFS over UnifiedReadView.
 * Never strips provenance/confidence and emits risk: "UNKNOWN" when
 * callers may exist that cannot be told apart (Honest Uncertainty Contract). A symbol without linked
 * callers is judged by who uses its name, and those hops are marked `name_match`.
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

  const walk = (): void => {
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
  };
  walk();

  const grade = (): RiskLevel => {
    if (hops.some((h) => h.provenance === "cross_boundary_exact" || h.depth >= 3) || hops.length >= 10) return "HIGH";
    return hops.length >= 3 ? "MEDIUM" : "LOW";
  };

  /** Judges symbols without linked callers by the text of the repository. */
  const byName = (nodes: readonly StoredNodeRow[]): { risk: RiskLevel; note: string; certain: boolean } | undefined => {
    const [node] = nodes;
    if (node === undefined || options.mentions === undefined || !nodes.every(isCodeSymbol)) return undefined;
    const word = wordOf(node);
    if (nodes.length === 1 && CONSTRUCTOR.test(word)) {
      const type = node.symbolUri.slice(0, node.symbolUri.lastIndexOf("."));
      const owner = view.getNodesInFile(node.filePath).find((n) => n.symbolUri === type);
      if (owner === undefined) return undefined;
      queue.push({ uri: type, depth: 0 });
      visited.add(type);
      walk();
      if (hops.length === 0) return byName([owner]);
      return { risk: grade(), note: `Runs when ${owner.name} is created, so these are the users of ${owner.name}.`, certain: true };
    }
    if (STARTED_BY_RUNTIME.test(word) && node.kind === "function") return { risk: "LOW", note: "Started by the runtime, not by code in this repository.", certain: true };
    const lines = options.mentions(word);
    if (lines === undefined) return undefined;
    const all = nodes.map((n) => nameUses(view, n, lines));
    const uses = [...new Map(all.flatMap((a) => a.uses).map((u) => [u.sourceUri, u])).values()];
    const sharedBy = all[0]?.sharedBy ?? 1;
    const inTests = nodes.every((n) => isTestPath(n.filePath));
    if (uses.length === 0) {
      return inTests
        ? { risk: "LOW", note: "Test code that nothing else names; a test runner may start it.", certain: true }
        : { risk: "LOW", note: `Nothing else in this repository names "${word}". Only a framework, a name built while running, or code outside the repository can call it.`, certain: true };
    }
    if (uses.every((u) => isTestPath(u.path)) && (inTests || sharedBy <= nodes.length)) {
      return { risk: "LOW", note: `Only tests name it: ${places(uses)}.`, certain: false };
    }
    const own = sharedBy <= nodes.length;
    if (!own && uses.length > MAX_SHARED_USES) {
      return {
        risk: "UNKNOWN",
        note: `No linked callers, and ${sharedBy} symbols are named "${word}", used in ${uses.length} places. Check: ${places(uses)}.`,
        certain: false,
      };
    }
    for (const u of uses.slice(0, maxNodes)) {
      hops.push({ depth: 1, sourceUri: u.sourceUri, targetUri: node.symbolUri, kind: "names", filePath: u.path, provenance: "name_match", confidence: own ? 0.5 : 0.3 });
      visited.add(u.sourceUri);
      // What reaches a use of a shared name is too loosely tied to this symbol.
      if (own) queue.push({ uri: u.sourceUri, depth: 1 });
    }
    walk();
    return {
      risk: grade(),
      note: own
        ? `No linked callers, but "${word}" is used in ${uses.length} place(s) and nothing else has that name: ${places(uses)}.`
        : `No linked callers. This is the most it can affect: ${sharedBy} symbols are named "${word}", used in ${uses.length} place(s): ${places(uses)}.`,
      certain: false,
    };
  };

  let risk: RiskLevel;
  let riskNote: string | undefined;
  let partial = false;
  const unlinked = hops.length === 0 ? byName(definitions) : undefined;

  if (matched.length === 0 && hops.length === 0) {
    risk = "UNKNOWN";
    const near = [...new Set(view.findNodesByUriOrName(targetUriOrName, 5).map((n) => n.symbolUri))];
    riskNote =
      `NoConfidentMatch: symbol "${targetUriOrName}" was not resolved in the active graph.` +
      (near.length > 0 ? ` Similar symbols: ${near.join(", ")}` : "");
  } else if (unlinked !== undefined) {
    risk = unlinked.risk;
    riskNote = unlinked.note;
    partial = !unlinked.certain;
  } else if (hops.length === 0) {
    risk = "UNKNOWN";
    riskNote =
      "No static callers found; symbol may be invoked dynamically, via framework hooks, or across an unindexed boundary.";
  } else {
    risk = grade();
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
    partial: truncated || partial || risk === "UNKNOWN",
  };
}

/** The first few uses, those outside tests before the rest. */
function places(uses: ReadonlyArray<{ path: string; line: number }>): string {
  const sorted = [...uses].sort((a, b) => Number(isTestPath(a.path)) - Number(isTestPath(b.path)));
  const shown = sorted.slice(0, 5).map((u) => `${u.path}:${u.line}`).join(", ");
  return uses.length > 5 ? `${shown} and ${uses.length - 5} more` : shown;
}
