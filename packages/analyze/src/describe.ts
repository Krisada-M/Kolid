import type { StoredNodeRow, UnifiedReadView } from "@kolid/store";

const USES = new Set(["calls", "renders", "references", "extends", "implements", "dispatches"]);
const MAX_SYMBOLS = 5;
const MAX_LINKS = 12;
const MAX_SOURCE_LINES = 120;
const MAX_PATH_STEPS = 8;

export interface DescribeOptions {
  /** Current text of a repo file. */
  read: (path: string) => string | undefined;
  maxChars: number;
}

const place = (n: StoredNodeRow): string => `${n.filePath}:${n.startLine}`;

/** One line per linked symbol, with the lines where the link is made. */
function links(edges: Array<{ uri: string; file: string; line: number | null; kind: string }>): string[] {
  const grouped = new Map<string, { kind: string; at: Set<string> }>();
  for (const e of edges) {
    const entry = grouped.get(e.uri) ?? { kind: e.kind, at: new Set<string>() };
    if (e.line !== null) entry.at.add(`${e.file}:${e.line}`);
    grouped.set(e.uri, entry);
  }
  const rows = [...grouped].map(([uri, { kind, at }]) => `  ${uri} [${kind}] ${[...at].slice(0, 3).join(", ")}${at.size > 3 ? ` +${at.size - 3}` : ""}`);
  return rows.length > MAX_LINKS ? [...rows.slice(0, MAX_LINKS), `  … ${rows.length - MAX_LINKS} more`] : rows;
}

function callPath(view: UnifiedReadView, from: string, to: string): string[] | undefined {
  const via = new Map<string, string>([[from, ""]]);
  let frontier = [from];
  for (let step = 0; step < MAX_PATH_STEPS && frontier.length > 0; step++) {
    const next: string[] = [];
    for (const uri of frontier) {
      for (const e of view.getOutgoingEdges(uri)) {
        if (via.has(e.targetUri) || !(USES.has(e.kind) || e.kind === "reexports")) continue;
        via.set(e.targetUri, uri);
        if (e.targetUri === to) {
          const path = [to];
          for (let at = uri; at !== ""; at = via.get(at) ?? "") path.unshift(at);
          return path;
        }
        next.push(e.targetUri);
      }
    }
    frontier = next;
  }
  return undefined;
}

/**
 * Everything usually needed about the symbols a question names: source, callers, callees and
 * how they reach each other. Empty when no word of the query is a symbol's exact name.
 */
export function describeSymbols(view: UnifiedReadView, query: string, options: DescribeOptions): string {
  const words = [...new Set([query.trim(), ...query.split(/[^\w$#./:-]+/)])].filter((w) => w.length > 2);
  const found = new Map<string, StoredNodeRow>();
  for (const word of words) {
    for (const n of view.findNodesByExactName(word)) if (found.size < MAX_SYMBOLS) found.set(n.symbolUri, n);
  }
  const nodes = [...found.values()];
  if (nodes.length === 0) return "";

  const out: string[] = [];
  for (const [i, a] of nodes.entries()) {
    for (const b of nodes.slice(i + 1)) {
      const path = callPath(view, a.symbolUri, b.symbolUri) ?? callPath(view, b.symbolUri, a.symbolUri);
      if (path !== undefined) out.push(`Path: ${path.join(" -> ")}`);
    }
  }
  for (const n of nodes) {
    out.push("", `## ${n.name} (${n.kind}) ${place(n)}`, `<${n.symbolUri}> [${n.provenance}:${n.confidence.toFixed(2)}]`);
    const callers = view.getIncomingEdges(n.symbolUri).filter((e) => USES.has(e.kind));
    const callees = view.getOutgoingEdges(n.symbolUri).filter((e) => USES.has(e.kind));
    out.push("Used by:", ...links(callers.map((e) => ({ uri: e.sourceUri, file: e.filePath, line: e.line, kind: e.kind }))));
    if (callers.length === 0) out.push("  none found statically");
    if (callees.length > 0) {
      out.push("Uses:", ...links(callees.map((e) => ({ uri: e.targetUri, file: e.filePath, line: e.line, kind: e.kind }))));
    }
    const lines = options.read(n.filePath)?.split("\n");
    if (lines !== undefined && n.endLine >= n.startLine) {
      const last = Math.min(n.endLine, n.startLine + MAX_SOURCE_LINES - 1);
      out.push("Source:", ...lines.slice(n.startLine - 1, last).map((l, k) => `${n.startLine + k}\t${l}`));
      if (last < n.endLine) out.push(`… ${n.endLine - last} more lines`);
    }
  }
  const text = `${out.join("\n").trimStart()}\n`;
  if (text.length <= options.maxChars) return text;
  const cut = text.lastIndexOf("\n", options.maxChars);
  return `${text.slice(0, cut)}\n… cut at ${options.maxChars} characters; pass a URI or raise maxChars.\n`;
}
