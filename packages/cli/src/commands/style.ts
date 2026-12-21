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
} from "@kolid/harness";
import { runCheckLogs, type RunCheckOptions } from "./check.js";
import { auditProjectStyle, listProjectFiles, STYLE_TOOL_NAME } from "./style-auditor.js";

const STYLE_GUIDE = `# Kolid code style

## Enforced by \`kolid style check\` (SARIF)
- Use camelCase file names. Framework routes and config files follow their required names.
- Prefer named exports. Default exports are reserved for page, layout, route, and config files.
- Import built-in modules with the \`node:\` protocol. Keep \`console.log\` in tests and scripts.
- Avoid the \`any\` type. Keep files at 500 lines or fewer.

## Review & Authoring Guidelines (checked in kolid-review, not by SARIF)
- Keep strict checks enabled. Accept unknown input as \`unknown\` and narrow it at the boundary.
- Model variants with discriminated unions. Use \`{ ok: true, value } | { ok: false, error }\` for expected failures.
- Keep functions at 80 lines or fewer.
- Use guard clauses to keep nesting at three levels or fewer.
- Use an options object when a function needs more than four parameters.
- Use intention-revealing names. Start boolean names with is, has, can, or should.
- Separate commands from queries. Keep decisions in the pure core and effects in the I/O shell.
- Name meaningful constants. Delete commented-out code. Explain why, not what.

Run \`kolid style check --ratchet\` before review.
`;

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

  if (validation.config.style === undefined) {
    const config = { ...validation.config, style: buildDefaultStyleConfig() };
    writeFileAtomic(configPath, JSON.stringify(config, null, 2) + "\n");
  }
  if (guide === null || force) writeFileAtomic(guidePath, STYLE_GUIDE);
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
  const log = auditProjectStyle(cwd, listProjectFiles(cwd), config.style);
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
