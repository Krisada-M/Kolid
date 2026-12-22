import { join } from "node:path";
import {
  assertNotSymlink,
  buildDefaultKolidConfig,
  ConfigSafetyError,
  buildDefaultStyleConfig,
  readKolidConfig,
  readSafeJsonObject,
  validateKolidConfig,
  writeFileAtomic,
  type KolidStyleConfig,
} from "@kolid/harness";
import { runCheckLogs, type RunCheckOptions } from "./check.js";
import { auditStyle, listProjectFiles, STYLE_TOOL_NAME } from "./style-auditor.js";
import { defaultExportStats, dominantNaming } from "./style-learn.js";

/** The guide states what this repository's config enforces, so an agent is never told a rule that is off. */
function styleGuide(style: KolidStyleConfig): string {
  const c = style.constraints ?? {};
  const naming = style.naming?.files;
  const enforced = [
    naming !== undefined && naming !== "any" && `Use ${naming} file names. Framework routes and config files follow their required names.`,
    ...(style.naming?.overrides ?? []).map((o) => `Files matching \`${o.glob}\` use ${o.files} names.`),
    style.exports?.forbidDefaultExport === true && "Prefer named exports. Default exports are reserved for page, layout, route, and config files.",
    c.preferNodeProtocol === true && "Import built-in modules with the `node:` protocol.",
    c.noConsoleLog === true && "Keep `console.log` in tests and scripts.",
    c.forbidAny === true && `Avoid the \`any\` type${c.allowAnyInTests === true ? " outside tests" : ""}.`,
    c.maxFileLines !== undefined && `Keep files at ${c.maxFileLines} lines or fewer.`,
    c.maxFunctionLines !== undefined && `Keep functions at ${c.maxFunctionLines} lines or fewer.`,
    c.maxNesting !== undefined && `Keep nesting at ${c.maxNesting} levels or fewer.`,
    c.maxParams !== undefined && `Take at most ${c.maxParams} parameters; use an options object beyond that.`,
    ...(style.architecture?.forbiddenImports ?? []).map((r) => `Do not import \`${r.to}\` from \`${r.from}\`.`),
  ].filter((line): line is string => typeof line === "string");
  const reviewed = [
    "Keep strict checks enabled. Accept unknown input as `unknown` and narrow it at the boundary.",
    "Model variants with discriminated unions. Use `{ ok: true, value } | { ok: false, error }` for expected failures.",
    c.maxFunctionLines === undefined && "Keep functions at 80 lines or fewer.",
    c.maxNesting === undefined && "Use guard clauses to keep nesting at three levels or fewer.",
    c.maxParams === undefined && "Use an options object when a function needs more than four parameters.",
    "Use intention-revealing names. Start boolean names with is, has, can, or should.",
    "Separate commands from queries. Keep decisions in the pure core and effects in the I/O shell.",
    "Name meaningful constants. Delete commented-out code. Explain why, not what.",
  ].filter((line): line is string => typeof line === "string");
  const list = (lines: string[]): string => lines.map((l) => `- ${l}`).join("\n");
  return `# Kolid code style

## Enforced by \`kolid style check\` (SARIF)
${list(enforced)}

## Review & Authoring Guidelines (checked in kolid-review, not by SARIF)
${list(reviewed)}

Run \`kolid style check --ratchet\` before review.
`;
}

/** Defaults adjusted to what the repository already does. A repository with too little code keeps the preset. */
function styleForRepository(cwd: string): KolidStyleConfig {
  const style = buildDefaultStyleConfig();
  const files = listProjectFiles(cwd);
  const naming = dominantNaming(files);
  if (naming.naming !== undefined) style.naming = { files: naming.naming };
  else if (naming.total >= 3) style.naming = { files: "any" };
  const { named, withDefault } = defaultExportStats(cwd, files);
  if (withDefault.length > 0 && withDefault.length / (named + withDefault.length) > 0.1) {
    style.exports = { ...style.exports, forbidDefaultExport: false };
  }
  return style;
}

export function runStyleInitCommand(cwd: string, { force }: { force: boolean }): number {
  const configPath = join(cwd, "kolid.json");
  const existing = readSafeJsonObject(configPath);
  const validation = validateKolidConfig(existing.exists ? existing.data : buildDefaultKolidConfig());
  if (!validation.valid) throw new ConfigSafetyError(`Invalid ${configPath}: ${validation.errors.join("; ")}`);

  const guideDir = join(cwd, ".kolid");
  const guidePath = join(guideDir, "style.md");
  const dir = assertNotSymlink(guideDir);
  if (dir !== null && !dir.isDirectory()) throw new ConfigSafetyError(`Expected a directory: ${guideDir}`);
  const guide = assertNotSymlink(guidePath);
  if (guide !== null && !guide.isFile()) throw new ConfigSafetyError(`Expected a regular file: ${guidePath}`);

  const style = validation.config.style ?? styleForRepository(cwd);
  if (validation.config.style === undefined) {
    writeFileAtomic(configPath, JSON.stringify({ ...validation.config, style }, null, 2) + "\n");
  }
  if (guide === null || force) writeFileAtomic(guidePath, styleGuide(style));
  return 0;
}

export async function runStyleCheckCommand(
  cwd: string,
  options: Pick<RunCheckOptions, "ratchet" | "updateBaseline" | "failOnSeverity"> & { baselinePath?: string | undefined },
): Promise<number> {
  const config = readKolidConfig(cwd);
  if (config?.style === undefined) {
    process.stdout.write("[kolid style] No style configured. Run kolid style init.\n");
    return 0;
  }
  const log = await auditStyle(cwd, listProjectFiles(cwd), config.style);
  const outcome = await runCheckLogs({
    ...options,
    cwd,
    baselinePath: options.baselinePath ?? config.sarif?.baselinePath ?? ".kolid/baseline.sarif",
    failOnSeverity: options.failOnSeverity ?? config.sarif?.failOnSeverity,
  }, [log], (name) => name === STYLE_TOOL_NAME);
  process.stdout.write(outcome.stdout);
  if (outcome.stderr) process.stderr.write(outcome.stderr);
  return outcome.exitCode;
}
