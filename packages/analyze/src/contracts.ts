import type { UnifiedReadView } from "@kolid/store";

/**
 * A contract is something other code relies on by name, where no compiler checks the name.
 * Providers describe it with `defines` and `removes` edges whose source is an ordered history
 * (`<scheme>://<history>`), and with `reads_*`, `writes_*`, `uses_*` or `maps_to_*` edges for each use.
 */
const DEFINES = "defines";
const REMOVES = "removes";
/** A use of a contract's members as a whole, whichever they are. */
const READS_MEMBERS = "reads_members";
const USE = /^(reads|writes|uses|maps_to)_/;

export interface BrokenContract {
  contractUri: string;
  removedAt: { filePath: string; line: number };
  user: { sourceUri: string; filePath: string; line: number };
  /** False when the use, or which history applies, is only inferred. */
  certain: boolean;
}

const directoryOf = (history: string): string => history.slice(history.indexOf("://") + 3);
const within = (path: string, dir: string): boolean => dir === "." || path === dir || path.startsWith(`${dir}/`);

const natural = new Intl.Collator("en", { numeric: true });

/** Uses of a removed contract, limited to those where this work changed the removal or the use. */
export function findBrokenContracts(view: UnifiedReadView): BrokenContract[] {
  const changed = new Set(view.getDeltaChanges().map((c) => c.filePath));
  if (changed.size === 0) return [];

  interface Event { history: string; filePath: string; line: number; col: number; removed: boolean }
  const events = new Map<string, Event[]>();
  for (const kind of [DEFINES, REMOVES]) {
    for (const e of view.getAllEdgesByKind(kind)) {
      const list = events.get(e.targetUri) ?? [];
      list.push({ history: e.sourceUri, filePath: e.filePath, line: e.line ?? 1, col: e.col ?? 0, removed: kind === REMOVES });
      events.set(e.targetUri, list);
    }
  }

  const broken: BrokenContract[] = [];
  for (const [contractUri, all] of events) {
    if (!all.some((e) => e.removed)) continue;
    const last = new Map<string, Event>();
    for (const e of all.sort((a, b) => natural.compare(a.filePath, b.filePath) || a.line - b.line || a.col - b.col)) {
      last.set(e.history, e);
    }
    const states = [...last.values()];
    const removal = states.find((e) => e.removed);
    if (removal === undefined) continue;
    // Another history still has it: which one the code means cannot be told from here. A history
    // kept above or below this one is a snapshot of it, and may simply not be regenerated yet.
    const home = directoryOf(removal.history);
    const elsewhere = states.some((e) => !e.removed && !within(directoryOf(e.history), home) && !within(home, directoryOf(e.history)));
    // A clean-up script can drop things it never made, for installations this code does not describe.
    const madeHere = (uri: string): boolean => events.get(uri)?.some((e) => !e.removed && e.history === removal.history) === true;
    const parent = contractUri.slice(0, contractUri.lastIndexOf("."));
    const uses = [
      ...view.getIncomingEdges(contractUri).filter((e) => e.kind !== READS_MEMBERS),
      // Reading every member may or may not depend on the one that went away.
      ...(parent.includes("://") ? view.getIncomingEdges(parent).filter((e) => e.kind === READS_MEMBERS) : []),
    ];
    for (const use of uses) {
      if (!USE.test(use.kind)) continue;
      // Tests kept beside a history exercise its older versions on purpose.
      if (home !== "." && within(use.filePath, home)) continue;
      if (!changed.has(removal.filePath) && !changed.has(use.filePath)) continue;
      broken.push({
        contractUri,
        removedAt: { filePath: removal.filePath, line: removal.line },
        user: { sourceUri: use.sourceUri, filePath: use.filePath, line: use.line ?? 1 },
        certain: !elsewhere && (madeHere(contractUri) || madeHere(parent)) && use.provenance !== "cross_boundary_inferred",
      });
    }
  }
  return broken.sort((a, b) => a.user.filePath.localeCompare(b.user.filePath) || a.user.line - b.user.line || a.contractUri.localeCompare(b.contractUri));
}
