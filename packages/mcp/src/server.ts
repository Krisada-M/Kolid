import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import {
  computeReverseImpact,
  describeSymbols,
  detectCycles,
  findBrokenContracts,
  findDuplicateHelpers,
  exploreSymbols,
  formatFileSkeleton,
  isCodeSymbol,
  wordOf,
} from "@kolid/analyze";
import {
  changedLines,
  findMentions,
  listDirtyPaths,
  listTrackedFiles,
  readBaseStoreSha,
  UnifiedReadView,
  type Mention,
  type StoredNodeRow,
  type StoreCoverageSummary,
} from "@kolid/store";

export type KolidMcpToolName =
  | "kolid_explore"
  | "kolid_impact"
  | "kolid_diff"
  | "kolid_check"
  | "kolid_status";

export interface McpToolDefinition {
  name: KolidMcpToolName;
  description: string;
  readOnlyHint: true;
}

export const KOLID_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: "kolid_explore",
    description:
      "Answer a question about code in one call. Name symbols in `query` to get their source, callers, callees and the call path between them; other words search by name. `filePath` returns a compact outline of a file.",
    readOnlyHint: true,
  },
  {
    name: "kolid_impact",
    description:
      "Compute bounded reverse blast radius with provenance/confidence on every edge and risk. Without linked callers it lists who uses the name (`name_match`); UNKNOWN means several symbols share it.",
    readOnlyHint: true,
  },
  {
    name: "kolid_diff",
    description:
      "Summarize working-tree delta impact against base store with partial/truncated flags.",
    readOnlyHint: true,
  },
  {
    name: "kolid_check",
    description:
      "Run architectural cycle detection and SARIF 2.1.0 ratchet gate returning only new violations.",
    readOnlyHint: true,
  },
  {
    name: "kolid_status",
    description:
      "Report Base Store vs Worktree Delta counts, tombstones, and any files that failed parsing.",
    readOnlyHint: true,
  },
] as const;

export interface McpServerContext {
  worktreeRoot: string;
  baseDbPath: string;
  deltaDbPath?: string | undefined;
}

export interface McpToolResponse {
  text: string;
  structuredContent: Record<string, unknown>;
  isError?: boolean | undefined;
}

/** Symbols a diff judges, worst first. */
const MAX_EDITED = 40;
const RISK_ORDER = ["HIGH", "UNKNOWN", "MEDIUM", "LOW"];

/** Searches the repository's text for a word; `ahead` are fetched together with the first. */
function mentionsIn(root: string, ahead: readonly string[] = []): (word: string) => readonly Mention[] | undefined {
  const known = new Map<string, readonly Mention[] | undefined>();
  return (word) => {
    if (!known.has(word)) {
      const wanted = [...new Set([word, ...ahead])].filter((w) => !known.has(w)).slice(0, 200);
      const found = findMentions(root, wanted);
      for (const w of wanted) known.set(w, found?.get(w));
    }
    return known.get(word);
  };
}

/** The innermost symbols around changed lines; every symbol of a new file. */
function editedSymbols(view: UnifiedReadView, root: string, base: string | undefined, changes: ReturnType<UnifiedReadView["getDeltaChanges"]>): StoredNodeRow[] {
  const lines = base === undefined ? undefined : changedLines(root, base);
  const found = new Map<string, StoredNodeRow>();
  for (const { filePath, status } of changes) {
    if (status === "deleted") continue;
    const nodes = view.getNodesInFile(filePath);
    const ranges = lines?.get(filePath);
    const innermost = (from: number, to: number): StoredNodeRow[] => {
      const touched = nodes.filter((n) => n.startLine <= to && from <= n.endLine);
      return touched.filter((n) => !touched.some((m) => m !== n && m.startLine >= n.startLine && m.endLine <= n.endLine && m.endLine - m.startLine < n.endLine - n.startLine));
    };
    for (const n of ranges === undefined ? nodes : ranges.flatMap((r) => innermost(r.start, r.end))) found.set(n.symbolUri, n);
  }
  return [...found.values()];
}

function assertSafeRelativePath(worktreeRoot: string, userPath: string): string {
  const root = resolve(worktreeRoot);
  const resolved = resolve(root, userPath);
  const rel = relative(root, resolved);
  if (
    rel === "" ||
    isAbsolute(rel) ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\")
  ) {
    throw new Error(`Path traversal rejected: "${userPath}" escapes worktree root.`);
  }
  return rel.replaceAll("\\", "/");
}

/**
 * Two-line honest coverage summary shared by `kolid status --coverage` and the
 * `kolid index` footer: line 1 answers "how covered" (files parsed, in-repo references
 * resolved); line 2 is graph size, external calls (not gaps), and non-code skipped.
 */
export function formatCoverageLines(c: StoreCoverageSummary): [string, string] {
  const domains = Object.entries(c.byDomain).map(([id, n]) => `${id}:${n}`).join(" ") || "none";
  const covered = c.coveredSupportedFileCount ?? c.totalIndexedFiles;
  const pct = c.supportedCoveragePct === undefined ? "n/a" : `${c.supportedCoveragePct.toFixed(1)}%`;
  const topExts = Object.entries(c.unindexedByExtension ?? {})
    .slice(0, 3)
    .map(([ext, n]) => `${ext}:${n}`)
    .join(" ");
  const skipped =
    c.unsupportedSkippedCount === undefined
      ? "n/a"
      : `${c.unsupportedSkippedCount} non-code${topExts ? ` (${topExts})` : ""}`;
  const resolved = c.internalRefResolvedPct === undefined ? "n/a" : `${c.internalRefResolvedPct.toFixed(2)}%`;
  return [
    `coverage: files ${covered}/${c.supportedTrackedFileCount ?? "?"} (${pct}) · internal refs ${resolved} resolved (${c.internalUnresolvedRefCount} left) · ${c.failedFileCount} failed`,
    `graph: ${c.totalNodes} nodes · ${c.totalEdges} edges · ${c.externalRefCount} external calls · ${domains} | skipped: ${skipped}`,
  ];
}

export function invokeKolidMcpTool(
  ctx: McpServerContext,
  toolName: KolidMcpToolName,
  args: Record<string, unknown> = {},
): McpToolResponse {
  const view = new UnifiedReadView(ctx.baseDbPath, ctx.deltaDbPath);
  try {
    switch (toolName) {
      case "kolid_explore": {
        if (typeof args["filePath"] === "string") {
          const safePath = assertSafeRelativePath(ctx.worktreeRoot, args["filePath"]);
          const skeleton = formatFileSkeleton(view, safePath);
          const nodes = view.getNodesInFile(safePath);
          return {
            text: skeleton,
            structuredContent: { mode: "skeleton", filePath: safePath, nodes },
          };
        }

        const query = typeof args["query"] === "string" ? args["query"] : "";
        const limit = typeof args["limit"] === "number" ? Math.min(args["limit"], 50) : 15;
        const results = exploreSymbols(view, query, limit);
        const lines = results.map(
          (r) =>
            `[${r.scope}${r.isTest ? "/test" : ""}] ${r.node.kind} ${r.node.name} (${r.node.filePath}:${r.node.startLine}) <${r.node.symbolUri}> [${r.node.provenance}:${r.node.confidence.toFixed(2)}]`,
        );
        const maxChars = typeof args["maxChars"] === "number" ? Math.min(Math.max(args["maxChars"], 1000), 60_000) : 16_000;
        const detail = describeSymbols(view, query, {
          maxChars,
          read: (path) => {
            try {
              return readFileSync(resolve(ctx.worktreeRoot, assertSafeRelativePath(ctx.worktreeRoot, path)), "utf8");
            } catch {
              return undefined;
            }
          },
        });
        return {
          text:
            lines.length === 0 && detail === ""
              ? `No symbols matched "${query}".\n`
              : [lines.join("\n"), detail.trimEnd()].filter((part) => part !== "").join("\n\n") + "\n",
          structuredContent: { mode: "search", query, count: results.length, results },
        };
      }

      case "kolid_impact": {
        const target = typeof args["target"] === "string" ? args["target"] : "";
        if (target.trim() === "") throw new Error('"target" must name a symbol, such as Server.start or ts://src/server.ts#start');
        const maxDepth = typeof args["maxDepth"] === "number" ? args["maxDepth"] : 4;
        const impact = computeReverseImpact(view, target, { maxDepth, mentions: mentionsIn(ctx.worktreeRoot) });
        const lines = [
          `Target: ${impact.targetUri}`,
          `Risk: ${impact.risk}${impact.riskNote !== undefined ? ` — ${impact.riskNote}` : ""}`,
          `Hops: ${impact.hops.length} (truncated=${String(impact.truncated)}, partial=${String(impact.partial)})`,
          ...impact.hops.map(
            (h) =>
              `  d=${h.depth} ${h.sourceUri} -[${h.kind}]-> ${h.targetUri} (${h.filePath}) [${h.provenance}:${h.confidence.toFixed(2)}]`,
          ),
        ];
        return {
          text: lines.join("\n") + "\n",
          structuredContent: impact as unknown as Record<string, unknown>,
        };
      }

      case "kolid_diff": {
        const changes = view.getDeltaChanges();
        const changedFiles = changes.map((c) => c.filePath);
        const edited = editedSymbols(view, ctx.worktreeRoot, readBaseStoreSha(ctx.baseDbPath), changes);
        const mentions = mentionsIn(ctx.worktreeRoot, edited.filter((n) => view.getIncomingEdges(n.symbolUri).length === 0).map(wordOf));
        const impactedTargets = edited.slice(0, MAX_EDITED).flatMap((n) => {
          const imp = computeReverseImpact(view, n.symbolUri, { maxDepth: 2, maxNodes: 20, mentions });
          // A setting that no code reads affects nothing worth a line.
          if (imp.hops.length === 0 && !isCodeSymbol(n)) return [];
          return [{ filePath: n.filePath, symbol: n.symbolUri, risk: imp.risk, hopCount: imp.hops.length, riskNote: imp.riskNote }];
        }).sort((a, b) => RISK_ORDER.indexOf(a.risk) - RISK_ORDER.indexOf(b.risk));
        const broken = findBrokenContracts(view);
        const duplicates = findDuplicateHelpers(view, {
          read: (path) => {
            try {
              return readFileSync(resolve(ctx.worktreeRoot, assertSafeRelativePath(ctx.worktreeRoot, path)), "utf8");
            } catch {
              return undefined;
            }
          },
        }).map(({ added, original, callers }) => ({
          added: added.symbolUri, filePath: added.filePath, line: added.startLine, original: original.symbolUri, callers,
          originalAt: `${original.filePath}:${original.startLine}`,
        }));
        const truncated = changedFiles.length > 20 || edited.length > MAX_EDITED;
        const text = [
          `Changed files in delta overlay: ${changedFiles.length} (truncated=${String(truncated)})`,
          ...changes.slice(0, 20).map((c) => `  ${c.status.padEnd(8)} ${c.filePath}`),
          ...(edited.length > 0 ? [`Edited symbols: ${edited.length}`] : []),
          ...impactedTargets.map((t) => `  - ${t.symbol.replace(/^\w+:\/\//, "")}: risk=${t.risk}, upstream=${t.hopCount}${t.riskNote === undefined ? "" : t.risk === "UNKNOWN" || t.hopCount === 0 ? ` (${t.riskNote.replace(/\.$/, "")})` : " (by name)"}`),
          ...(broken.length > 0 ? [`Broken contracts: ${broken.length}`] : []),
          ...broken.slice(0, 50).map(
            (b) =>
              `  ${b.certain ? "BROKEN" : "UNKNOWN"} ${b.user.filePath}:${b.user.line} ${b.user.sourceUri} uses ${b.contractUri}, removed at ${b.removedAt.filePath}:${b.removedAt.line}`,
          ),
          ...duplicates.slice(0, 20).map((d) => `  DUPLICATE ${d.filePath}:${d.line} ${d.added} repeats ${d.original} (${d.originalAt}, ${d.callers} callers); use the original if it fits`),
        ].join("\n") + "\n";

        return {
          text,
          structuredContent: {
            changedFiles,
            changes: changes.map(({ filePath, status }) => ({ filePath, status })),
            impactedTargets,
            brokenContracts: broken,
            duplicates,
            truncated,
            partial: truncated,
          },
        };
      }

      case "kolid_check": {
        const cycles = detectCycles(view, "imports");
        const lines =
          cycles.length === 0
            ? ["[kolid_check] 0 import cycles detected."]
            : [
                `[kolid_check] ${cycles.length} import cycle(s) detected:`,
                ...cycles.map((c) => `  - ${c.nodes.join(" -> ")} -> ${c.nodes[0] ?? ""}`),
              ];
        return {
          text: lines.join("\n") + "\n",
          structuredContent: { cycleCount: cycles.length, cycles },
        };
      }

      case "kolid_status": {
        const status = view.getStatus();
        const lines = [
          `Base files: ${status.baseFileCount}`,
          `Delta files: ${status.deltaFileCount}`,
          `Tombstones: ${status.tombstoneCount}`,
          `Failed parses: ${status.failedFiles.length}`,
          ...(status.outdated ? ["Outdated: indexed by another Kolid version. Run 'kolid index'."] : []),
          ...status.failedFiles.map((f) => `  - FAILED ${f.filePath}: ${f.error ?? "unknown error"}`),
        ];
        if (args["coverage"] !== true) {
          return {
            text: lines.join("\n") + "\n",
            structuredContent: status as unknown as Record<string, unknown>,
          };
        }

        const coverage = view.getCoverageSummary(listTrackedFiles(ctx.worktreeRoot));
        const dirty = listDirtyPaths(ctx.worktreeRoot);
        const worktreeSync = dirty === undefined ? undefined : view.diagnoseWorktreeSync(ctx.worktreeRoot, dirty);
        lines.push("Coverage:", ...formatCoverageLines(coverage).map((l) => `  ${l}`));
        if (coverage.zeroArtifactFiles.length > 0) {
          lines.push(`  zero-artifact: ${coverage.zeroArtifactFiles.join(", ")}`);
        }
        if (coverage.topUnresolvedRefs.length > 0) {
          lines.push(`  top unresolved: ${coverage.topUnresolvedRefs.map((r) => `${r.targetName}×${r.count}`).join(", ")}`);
        }
        lines.push(
          worktreeSync === undefined
            ? "  worktree: unknown (not a git repository)"
            : `  worktree: ${worktreeSync.state} (dirty=${worktreeSync.dirtyCount}${
                worktreeSync.driftFiles.length > 0 ? `; drift: ${worktreeSync.driftFiles.join(", ")}` : ""
              })`,
        );
        return {
          text: lines.join("\n") + "\n",
          structuredContent: { ...status, coverage, worktreeSync },
        };
      }
    }
  } finally {
    view.close();
  }
}
