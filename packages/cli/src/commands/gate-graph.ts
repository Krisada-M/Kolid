import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileImports, findBrokenContracts, findDuplicateHelpers } from "@kolid/analyze";
import type { ForbiddenImport, KolidConfig } from "@kolid/harness";
import type { SarifLog, SarifResult } from "@kolid/sarif";
import { reconcileWorktree, UnifiedReadView } from "@kolid/store";
import type { ResolvedWorktreeStorePaths } from "./graph-paths.js";

/** A view of the worktree as it is now. Builds the base first when it is missing or outdated. */
export async function withCurrentGraph<T>(
  cwd: string,
  use: (view: UnifiedReadView, paths: ResolvedWorktreeStorePaths) => T | Promise<T>,
): Promise<T> {
  const { resolveGraphContext, runIndexCommand } = await import("./index-cmd.js");
  let context = await resolveGraphContext(cwd);
  if (!context.paths.baseExists || isOutdated(context.paths.baseDbPath)) {
    await runIndexCommand(cwd, { progress: false });
    context = await resolveGraphContext(cwd);
  } else {
    const registry = await context.openRegistry();
    await reconcileWorktree({
      worktreeRoot: context.paths.worktreeRoot,
      baseDbPath: context.paths.baseDbPath,
      deltaDbPath: context.paths.deltaDbPath,
      baseSha: context.paths.baseSha,
      extractFile: (ctx) => registry.extractFile(ctx),
      loadResolvers: (files) => registry.loadProviders(files),
      resolveModule: (ctx) => registry.resolveModule(ctx),
      maxFileBytes: context.paths.config?.cache?.maxFileBytes,
    });
  }
  const view = new UnifiedReadView(context.paths.baseDbPath, context.paths.deltaDbPath);
  try {
    return await use(view, context.paths);
  } finally {
    view.close();
  }
}

function isOutdated(baseDbPath: string): boolean {
  const view = new UnifiedReadView(baseDbPath);
  try {
    return view.isOutdated();
  } finally {
    view.close();
  }
}

function result(ruleId: string, level: "error" | "warning", file: string, line: number, text: string): SarifResult {
  return {
    ruleId,
    level,
    message: { text },
    locations: [{ physicalLocation: { artifactLocation: { uri: file }, region: { startLine: line } } }],
  };
}

const log = (name: string, results: SarifResult[]): SarifLog => ({ version: "2.1.0", runs: [{ tool: { driver: { name } }, results }] });

const under = (file: string, dir: string): boolean => file === dir || file.startsWith(`${dir.replace(/\/$/, "")}/`);

export function auditArchitecture(view: UnifiedReadView, rules: readonly ForbiddenImport[]): SarifLog {
  const results: SarifResult[] = [];
  for (const imp of fileImports(view)) {
    const rule = rules.find((r) => under(imp.from, r.from) && under(imp.to, r.to) && !(imp.typeOnly && r.allowTypeImports === true));
    if (rule === undefined) continue;
    results.push(
      result("kolid/arch-import-direction", "error", imp.from, imp.line ?? 1, `${rule.from} must not import from ${rule.to} (imports ${imp.to})`),
    );
  }
  return log("kolid-architecture", results);
}

const label = (uri: string): string => uri.replace(/^[a-z-]+:\/\//, "").replace(/^table\//, "").split("#").pop() ?? uri;

export function auditContracts(view: UnifiedReadView): SarifLog {
  return log(
    "kolid-contracts",
    findBrokenContracts(view).map((b) =>
      result(
        "kolid/contract-removed",
        b.certain ? "error" : "warning",
        b.user.filePath,
        b.user.line,
        `${label(b.user.sourceUri)} ${b.certain ? "still uses" : "may still use"} ${label(b.contractUri)}, removed at ${b.removedAt.filePath}:${b.removedAt.line}`,
      ),
    ),
  );
}

/** Never an error: two functions may look alike for a reason. */
function auditDuplicates(view: UnifiedReadView, root: string): SarifLog {
  const read = (path: string): string | undefined => {
    try {
      return readFileSync(join(root, path), "utf8");
    } catch {
      return undefined;
    }
  };
  return log(
    "kolid-duplicates",
    findDuplicateHelpers(view, { read }).map(({ added, original, callers }) =>
      result(
        "kolid/duplicate-helper",
        "warning",
        added.filePath,
        added.startLine,
        `${added.name} repeats ${original.name} at ${original.filePath}:${original.startLine}, which has ${callers} caller${callers === 1 ? "" : "s"}`,
      ),
    ),
  );
}

/** Graph-backed findings for `kolid check` and the Stop hook. */
export async function auditGraph(cwd: string, config: KolidConfig): Promise<SarifLog[]> {
  return withCurrentGraph(cwd, (view, paths) => {
    const logs: SarifLog[] = [];
    const rules = config.style?.architecture?.forbiddenImports ?? [];
    if (rules.length > 0) logs.push(auditArchitecture(view, rules));
    if (config.contracts === true) logs.push(auditContracts(view));
    if (config.duplicates === true) logs.push(auditDuplicates(view, paths.worktreeRoot));
    return logs;
  });
}
