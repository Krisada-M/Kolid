import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileImports, oneWayDirections } from "@kolid/analyze";
import {
  ConfigSafetyError,
  FILE_NAMINGS,
  buildDefaultKolidConfig,
  readSafeJsonObject,
  validateKolidConfig,
  writeFileAtomic,
  type FileNaming,
  type KolidStyleConfig,
} from "@kolid/harness";
import { withCurrentGraph } from "./gate-graph.js";
import { isAuditedSource, isTestFile, listProjectFiles, matchesFileNaming, stripCommentsAndStringsPreserveLines } from "./style-auditor.js";

/** A habit needs this many examples, and this share of them, before it counts as a convention. */
const MIN_EXAMPLES = 8;
const MIN_SHARE = 0.9;
const MIN_IMPORTS = 10;
const MIN_IMPORTING_FILES = 4;

export interface StyleProposal {
  id: string;
  rule: string;
  follows: number;
  exceptions: number;
  examples: string[];
  apply(style: KolidStyleConfig): KolidStyleConfig;
}

export interface NamingStats {
  naming: FileNaming | undefined;
  follows: number;
  total: number;
  exceptions: string[];
}

/** Single lowercase words fit several conventions, so only names that tell them apart are counted. */
export function dominantNaming(files: readonly string[]): NamingStats {
  const telling = files.filter((f) => isAuditedSource(f) && FILE_NAMINGS.filter((n) => matchesFileNaming(f, n)).length === 1);
  const ranked = FILE_NAMINGS.map((naming) => ({ naming, hits: telling.filter((f) => matchesFileNaming(f, naming)) })).sort(
    (a, b) => b.hits.length - a.hits.length,
  );
  const best = ranked[0];
  const follows = best?.hits.length ?? 0;
  const clear = follows >= MIN_EXAMPLES && follows / telling.length >= MIN_SHARE;
  return {
    naming: clear ? best?.naming : undefined,
    follows,
    total: telling.length,
    exceptions: clear && best !== undefined ? telling.filter((f) => !matchesFileNaming(f, best.naming)) : [],
  };
}

const DEFAULT_EXPORT = /^\s*export\s+default\b/m;
const ANY_EXPORT = /^\s*export\b/m;

export function defaultExportStats(cwd: string, files: readonly string[]): { named: number; withDefault: string[] } {
  let named = 0;
  const withDefault: string[] = [];
  for (const file of files) {
    if (!isAuditedSource(file) || isTestFile(file) || /\.config\.|(^|\/)(page|layout|route)\.[^/]+$/.test(file)) continue;
    const code = stripCommentsAndStringsPreserveLines(readFileSync(join(cwd, file), "utf8"));
    if (DEFAULT_EXPORT.test(code)) withDefault.push(file);
    else if (ANY_EXPORT.test(code)) named++;
  }
  return { named, withDefault };
}

function namingProposals(files: readonly string[], notes: string[]): StyleProposal[] {
  const repo = dominantNaming(files);
  const proposals: StyleProposal[] = [];
  if (repo.naming !== undefined) {
    const naming = repo.naming;
    proposals.push({
      id: "file-naming",
      rule: `file names use ${naming}`,
      follows: repo.follows,
      exceptions: repo.exceptions.length,
      examples: repo.exceptions.slice(0, 3),
      apply: (style) => ({ ...style, naming: { ...style.naming, files: naming } }),
    });
  } else if (repo.total > 0) {
    notes.push(`file-naming: no convention covers ${MIN_SHARE * 100}% of at least ${MIN_EXAMPLES} telling names (best ${repo.follows} of ${repo.total})`);
  }
  // A directory may differ from the rest: PascalCase components beside camelCase utilities.
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const dir = posix.dirname(f);
    byDir.set(dir, [...(byDir.get(dir) ?? []), f]);
  }
  for (const [dir, group] of [...byDir].sort(([a], [b]) => a.localeCompare(b))) {
    const local = dominantNaming(group);
    if (dir === "." || local.naming === undefined || local.naming === repo.naming) continue;
    const naming = local.naming;
    const glob = `${dir}/*`;
    proposals.push({
      id: `file-naming:${dir}`,
      rule: `file names in ${dir} use ${naming}`,
      follows: local.follows,
      exceptions: local.exceptions.length,
      examples: local.exceptions.slice(0, 3),
      apply: (style) => ({
        ...style,
        naming: { ...style.naming, overrides: [...(style.naming?.overrides ?? []).filter((o) => o.glob !== glob), { glob, files: naming }] },
      }),
    });
  }
  return proposals;
}

async function proposeRules(cwd: string): Promise<{ proposals: StyleProposal[]; notes: string[] }> {
  const files = listProjectFiles(cwd);
  const notes: string[] = [];
  const proposals = namingProposals(files, notes);

  const { named, withDefault } = defaultExportStats(cwd, files);
  if (named >= MIN_EXAMPLES && named / (named + withDefault.length) >= MIN_SHARE) {
    proposals.push({
      id: "named-exports",
      rule: "modules use named exports",
      follows: named,
      exceptions: withDefault.length,
      examples: withDefault.slice(0, 3),
      apply: (style) => ({ ...style, exports: { ...style.exports, forbidDefaultExport: true } }),
    });
  }

  const directions = await withCurrentGraph(cwd, (view) =>
    oneWayDirections(fileImports(view), { minImports: MIN_IMPORTS, minFiles: MIN_IMPORTING_FILES, ignore: isTestFile }),
  );
  for (const d of directions) {
    proposals.push({
      id: `imports:${d.from}->${d.to}`,
      rule: `${d.from} does not import from ${d.to}`,
      follows: d.imports,
      exceptions: 0,
      examples: [`${d.to} imports ${d.from} ${d.imports} times in ${d.files} files, never the reverse`],
      apply: (style) => {
        const rules = style.architecture?.forbiddenImports ?? [];
        if (rules.some((r) => r.from === d.from && r.to === d.to)) return style;
        return { ...style, architecture: { ...style.architecture, forbiddenImports: [...rules, { from: d.from, to: d.to }] } };
      },
    });
  }
  return { proposals, notes };
}

export async function runStyleLearnCommand(cwd: string, options: { accept: readonly string[]; json: boolean }): Promise<number> {
  const { proposals, notes } = await proposeRules(cwd);

  if (options.accept.length > 0) {
    const wanted = options.accept.includes("all") ? proposals : proposals.filter((p) => options.accept.includes(p.id));
    const unknown = options.accept.filter((id) => id !== "all" && !proposals.some((p) => p.id === id));
    if (unknown.length > 0) {
      process.stderr.write(`kolid style learn: no such proposal: ${unknown.join(", ")}\n`);
      return 1;
    }
    const configPath = join(cwd, "kolid.json");
    const existing = readSafeJsonObject(configPath);
    const validation = validateKolidConfig(existing.exists ? existing.data : buildDefaultKolidConfig());
    if (!validation.valid) throw new ConfigSafetyError(`Invalid ${configPath}: ${validation.errors.join("; ")}`);
    const style = wanted.reduce<KolidStyleConfig>((s, p) => p.apply(s), validation.config.style ?? { preset: "custom" });
    writeFileAtomic(configPath, `${JSON.stringify({ ...validation.config, style }, null, 2)}\n`);
    process.stdout.write(wanted.map((p) => `accepted ${p.id}: ${p.rule}\n`).join(""));
    if (wanted.some((p) => p.exceptions > 0)) {
      process.stdout.write('Existing exceptions: run "kolid check --update-baseline" once so only new ones block.\n');
    }
    return 0;
  }

  if (options.json) {
    const plain = proposals.map(({ apply: _apply, ...rest }) => rest);
    process.stdout.write(`${JSON.stringify({ proposals: plain, notes }, null, 2)}\n`);
    return 0;
  }
  for (const p of proposals) {
    process.stdout.write(`${p.id}\n  ${p.rule}: ${p.follows} follow, ${p.exceptions} do not\n`);
    for (const e of p.examples) process.stdout.write(`    ${e}\n`);
  }
  for (const note of notes) process.stdout.write(`skipped ${note}\n`);
  process.stdout.write(
    proposals.length === 0
      ? "No convention is clear enough to propose.\n"
      : 'Nothing was changed. Accept rules with "kolid style learn --accept <id>" (repeatable) or "--accept all".\n',
  );
  return 0;
}
