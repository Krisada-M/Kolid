import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { CanonicalEdge, CanonicalNode, ExtractedFileResult } from "@kolid/kernel/graph-types";

const execFileAsync = promisify(execFile);

/**
 * Decoded SCIP Document shape (compatible with JSON-decoded SCIP protobuf).
 * Reference: https://github.com/sourcegraph/scip/blob/main/scip.proto
 */
export interface ScipOccurrence {
  /** [startLine, startChar, endChar] (3 elems) or [startLine, startChar, endLine, endChar] (4 elems) */
  range: readonly number[];
  /** Optional enclosing range for definitions [startLine, startChar, endLine, endChar] */
  enclosingRange?: readonly number[] | undefined;
  symbol: string;
  /** Bitmask: 0x1 = Definition, 0x2 = Import, 0x4 = WriteAccess, 0x8 = ReadAccess */
  symbolRoles?: number | undefined;
}

export interface ScipSymbolInfo {
  symbol: string;
  kind?: string | undefined;
  displayName?: string | undefined;
}

export interface ScipDocument {
  relativePath: string;
  language?: string | undefined;
  occurrences: readonly ScipOccurrence[];
  symbols?: readonly ScipSymbolInfo[] | undefined;
}

export interface ScipIndexPayload {
  documents: readonly ScipDocument[];
}

export interface NormalizedRange {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

const ROLE_DEFINITION = 0x1;

export function normalizeScipRange(raw: readonly number[]): NormalizedRange {
  const sLine = (raw[0] ?? 0) + 1;
  const sCol = (raw[1] ?? 0) + 1;
  if (raw.length >= 4) {
    return {
      startLine: sLine,
      startCol: sCol,
      endLine: (raw[2] ?? raw[0] ?? 0) + 1,
      endCol: (raw[3] ?? raw[1] ?? 0) + 1,
    };
  }
  return {
    startLine: sLine,
    startCol: sCol,
    endLine: sLine,
    endCol: (raw[2] ?? raw[1] ?? 0) + 1,
  };
}

/**
 * Namespace SCIP `local N` symbols by relative file path so local variables
 * across different files never collide in the graph.
 */
export function normalizeScipSymbolUri(relativePath: string, rawSymbol: string): string {
  const trimmed = rawSymbol.trim();
  if (/^local\s+\d+$/.test(trimmed)) {
    return `${relativePath}::${trimmed}`;
  }
  return trimmed;
}

function extractDisplayNameFromScip(symbol: string, info?: ScipSymbolInfo): string {
  if (info?.displayName !== undefined && info.displayName.length > 0) {
    return info.displayName;
  }
  const cleaned = symbol.replace(/[().#`]+$/g, "");
  const parts = cleaned.split(/[\/.#:\s]+/).filter((p) => p.length > 0);
  return parts[parts.length - 1] ?? symbol;
}

function isRangeContained(outer: NormalizedRange, inner: NormalizedRange): boolean {
  if (inner.startLine < outer.startLine || inner.endLine > outer.endLine) {
    return false;
  }
  if (inner.startLine === outer.startLine && inner.startCol < outer.startCol) {
    return false;
  }
  if (inner.endLine === outer.endLine && inner.endCol > outer.endCol) {
    return false;
  }
  return true;
}

function rangeSpanScore(r: NormalizedRange): number {
  return (r.endLine - r.startLine) * 10_000 + (r.endCol - r.startCol);
}

/**
 * Convert a decoded SCIP document into Kolid CanonicalNodes and CanonicalEdges.
 * Implements:
 * 1. Path-namespacing for `local N`
 * 2. Fallback CST kind enrichment (handles scip-typescript omitting SymbolInformation.kind)
 * 3. O(n log n) Interval-Containment Sweep-Line to synthesize `calls(A, B)` edges
 */
export function extractFromScipDocument(
  doc: ScipDocument,
  domainId: string,
  kindEnricher?: (symbolUri: string, startLine: number) => string | undefined,
): ExtractedFileResult {
  const infoBySymbol = new Map<string, ScipSymbolInfo>();
  for (const s of doc.symbols ?? []) {
    infoBySymbol.set(s.symbol, s);
  }

  interface DefScope {
    symbolUri: string;
    scope: NormalizedRange;
    span: number;
  }

  const nodes: CanonicalNode[] = [];
  const edges: CanonicalEdge[] = [];
  const defScopes: DefScope[] = [];
  const seenDefs = new Set<string>();

  // Pass 1: Definitions & Enclosing Scopes
  for (const occ of doc.occurrences) {
    const roles = occ.symbolRoles ?? 0;
    if ((roles & ROLE_DEFINITION) === 0) continue;

    const uri = normalizeScipSymbolUri(doc.relativePath, occ.symbol);
    const range = normalizeScipRange(occ.range);
    const enc =
      occ.enclosingRange !== undefined && occ.enclosingRange.length >= 3
        ? normalizeScipRange(occ.enclosingRange)
        : range;

    if (!seenDefs.has(uri)) {
      seenDefs.add(uri);
      const info = infoBySymbol.get(occ.symbol);
      const kind =
        info?.kind ??
        kindEnricher?.(uri, range.startLine) ??
        "symbol";

      nodes.push({
        symbolUri: uri,
        name: extractDisplayNameFromScip(occ.symbol, info),
        kind,
        startLine: enc.startLine,
        endLine: enc.endLine,
        provenance: "scip_exact",
        confidence: 1.0,
      });
    }

    defScopes.push({
      symbolUri: uri,
      scope: enc,
      span: rangeSpanScore(enc),
    });
  }

  // Sort scopes by startLine ascending, smallest span first for innermost containment
  defScopes.sort((a, b) => {
    if (a.scope.startLine !== b.scope.startLine) {
      return a.scope.startLine - b.scope.startLine;
    }
    return a.span - b.span;
  });

  // Pass 2: Interval-Containment Sweep-Line for non-definition references -> calls(enclosing, target)
  const refs = doc.occurrences
    .filter((o) => ((o.symbolRoles ?? 0) & ROLE_DEFINITION) === 0)
    .map((o) => ({
      uri: normalizeScipSymbolUri(doc.relativePath, o.symbol),
      range: normalizeScipRange(o.range),
    }))
    .sort((a, b) => a.range.startLine - b.range.startLine || a.range.startCol - b.range.startCol);

  const activeScopes: DefScope[] = [];
  let scopeCursor = 0;

  for (const ref of refs) {
    while (
      scopeCursor < defScopes.length &&
      defScopes[scopeCursor]!.scope.startLine <= ref.range.startLine
    ) {
      activeScopes.push(defScopes[scopeCursor]!);
      scopeCursor++;
    }

    // Evict expired scopes
    for (let i = activeScopes.length - 1; i >= 0; i--) {
      if (activeScopes[i]!.scope.endLine < ref.range.startLine) {
        activeScopes.splice(i, 1);
      }
    }

    // Pick innermost enclosing definition
    let innermost: DefScope | undefined;
    for (const candidate of activeScopes) {
      if (isRangeContained(candidate.scope, ref.range)) {
        if (innermost === undefined || candidate.span < innermost.span) {
          innermost = candidate;
        }
      }
    }

    if (innermost !== undefined && innermost.symbolUri !== ref.uri) {
      edges.push({
        sourceUri: innermost.symbolUri,
        targetUri: ref.uri,
        kind: "calls",
        line: ref.range.startLine,
        col: ref.range.startCol,
        provenance: "scip_exact",
        confidence: 1.0,
      });
    }
  }

  return {
    relativePath: doc.relativePath,
    domainId,
    parseStatus: "ok",
    nodes,
    edges,
    unresolvedRefs: [],
    objectMembers: [],
  };
}

export interface RunScipIndexerOptions {
  command: string;
  args: readonly string[];
  cwd: string;
  timeoutMs?: number | undefined;
}

/**
 * Execute an external compiler-grade SCIP indexer (`scip-typescript`, `rust-analyzer scip`)
 * in an isolated subprocess with strict timeout so failures never block the query hot path.
 */
export async function runScipIndexerSubprocess(
  options: RunScipIndexerOptions,
): Promise<{ ok: boolean; stdout: string; stderr: string; timedOut: boolean }> {
  try {
    const { stdout, stderr } = await execFileAsync(options.command, [...options.args], {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 32 * 1024 * 1024,
    });
    return { ok: true, stdout, stderr, timedOut: false };
  } catch (err) {
    const e = err as { killed?: boolean; signal?: string; stdout?: string; stderr?: string; message?: string };
    const timedOut = e.killed === true || e.signal === "SIGTERM";
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? e.message ?? String(err),
      timedOut,
    };
  }
}
