import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readKolidConfig, readSafeJsonObject, type KolidProofConfig } from "@kolid/harness";
import { globToRegExp } from "@kolid/harness/policy";
import { listTrackedFiles } from "@kolid/store";
import { runDoctorCommand } from "./doctor.js";
import { DEFAULT_BASE_REF, tryGit, usualBase } from "./graph-paths.js";
import { runInitCommand } from "./init.js";
import { passes } from "./probe.js";
import { DEFAULT_TEST_GLOBS } from "./proof-state.js";
import { expand } from "./proof.js";
import { homeOf, installAgents, type RunSetupOptions, type SetupTarget } from "./setup.js";

const TRIAL_MS = 60_000;
/** The smallest test may be an end-to-end one that needs a server, so a few get a chance. */
const TRIAL_FILES = 3;

/** Agents that have a gate, with what shows that a repository uses them and where a person keeps them. */
const AGENTS: ReadonlyArray<{ target: SetupTarget; inRepo: readonly string[]; inHome: string }> = [
  { target: "claude", inRepo: [".claude", "CLAUDE.md"], inHome: ".claude" },
  { target: "codex", inRepo: [".codex"], inHome: ".codex" },
  { target: "cursor", inRepo: [".cursor", ".cursorrules"], inHome: ".cursor" },
];

/** Agents the repository already uses; if it names none, those the person has. */
function findAgents(root: string, home: string): SetupTarget[] {
  const inRepo = AGENTS.filter((a) => a.inRepo.some((f) => existsSync(join(root, f))));
  const found = inRepo.length > 0 ? inRepo : AGENTS.filter((a) => existsSync(join(home, a.inHome)));
  return found.map((a) => a.target);
}

/** Options of a test script that do not decide whether a test can run. */
const HARMLESS = /^--(?:test|run|watch(?:All)?(?:=\w+)?|coverage|ci|silent|verbose|passWithNoTests)$/;

function javascriptCommand(root: string): string | undefined {
  const pkg = readSafeJsonObject(join(root, "package.json"));
  if (!pkg.exists) return undefined;
  const { dependencies, devDependencies, scripts } = pkg.data as Partial<Record<string, Record<string, unknown>>>;
  const script = String(scripts?.["test"] ?? "");
  // One small test may pass without a loader or a variable that the others need.
  if (script.split(/\s+/).some((word) => /^-|^\w+=/.test(word) && !HARMLESS.test(word))) return undefined;
  const uses = (name: string): boolean => dependencies?.[name] !== undefined || devDependencies?.[name] !== undefined;
  const has = (file: string): boolean => existsSync(join(root, file));
  const run = has("pnpm-lock.yaml") ? "pnpm" : has("yarn.lock") ? "yarn" : has("bun.lock") || has("bun.lockb") ? "bunx" : "npx";
  if (uses("vitest")) return `${run} vitest run {files}`;
  if (uses("jest")) return `${run} jest {files}`;
  const own = ["bun test", "node --test"].find((c) => script.startsWith(c));
  return own && `${own} {files}`;
}

function pythonCommand(root: string): string {
  const run = existsSync(join(root, "uv.lock")) ? "uv run " : existsSync(join(root, "poetry.lock")) ? "poetry run " : "";
  return `${run}pytest {files}`;
}

const LANGUAGES: ReadonlyArray<{ name: string; files: RegExp; command: (root: string) => string | undefined }> = [
  { name: "JavaScript", files: /\.[cm]?[jt]sx?$/, command: javascriptCommand },
  { name: "Go", files: /\.go$/, command: (root) => (existsSync(join(root, "go.mod")) ? "go test {dirs}" : undefined) },
  { name: "Python", files: /\.py$/, command: pythonCommand },
  { name: "Rust", files: /\.rs$/, command: () => undefined },
];

type ProofPlan = { ok: true; command: string; samples: string[] } | { ok: false; why: string };

/** The test command of the repository, when there can be only one. */
function planProof(root: string): ProofPlan {
  const globs = DEFAULT_TEST_GLOBS.map(globToRegExp);
  const size = (file: string): number | undefined => lstatSync(join(root, file), { throwIfNoEntry: false })?.size;
  const tests = (listTrackedFiles(root) ?? []).filter((f) => globs.some((g) => g.test(f)) && size(f) !== undefined);
  const used = LANGUAGES.filter((l) => tests.some((f) => l.files.test(f)));
  const [language] = used;
  if (language === undefined) return { ok: false, why: "no test files found" };
  if (used.length > 1) return { ok: false, why: `there are tests in ${used.map((l) => l.name).join(" and ")}, and one command has to run them all` };
  const command = language.command(root);
  if (command === undefined) return { ok: false, why: `Kolid cannot tell how to run single ${language.name} test files here` };
  const samples = tests.filter((f) => language.files.test(f)).sort((a, b) => (size(a) ?? 0) - (size(b) ?? 0)).slice(0, TRIAL_FILES);
  return { ok: true, command, samples };
}

/** Only a command that has passed here is written down: a wrong one would block every agent. */
async function tryProof(root: string, plan: ProofPlan): Promise<{ proof: KolidProofConfig } | { why: string }> {
  if (!plan.ok) return { why: plan.why };
  const deadline = Date.now() + TRIAL_MS;
  // Otherwise npx downloads a missing runner without asking.
  const env = { ...process.env, npm_config_yes: "false" };
  for (const sample of plan.samples) {
    const command = expand(plan.command, [sample]);
    process.stdout.write(`Trying the tests: ${command}\n`);
    if (await passes(command, root, env, Math.max(deadline - Date.now(), 1))) return { proof: { command: plan.command } };
  }
  return { why: `\`${expand(plan.command, plan.samples.slice(0, 1))}\` did not pass here` };
}

const proofIsOff = (why: string): string =>
  `proof of done is off: ${why}.\n  To turn it on, add to kolid.json: "proof": { "command": "<your test command> {files}" }\n`;

/** Everything a repository needs, from what it already says about itself. Safe to run again. */
export async function runGuidedSetup(options: RunSetupOptions, cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const root = tryGit(cwd, ["rev-parse", "--show-toplevel"]);
  if (root === undefined) {
    process.stderr.write("kolid setup: this is not a Git repository. Run it inside one.\n");
    return 1;
  }
  const isNew = readKolidConfig(root) === undefined;
  const agents: RunSetupOptions = { ...options, targets: findAgents(root, homeOf(env)), project: true, keepServer: options.httpPort === undefined };

  if (options.dryRun === true) {
    const plan = planProof(root);
    process.stdout.write(
      isNew
        ? `[dry-run] kolid.json: compares with ${usualBase(root) ?? DEFAULT_BASE_REF}; ${plan.ok ? `proof of done runs ${plan.command}, if it passes on one test\n` : proofIsOff(plan.why)}`
        : "[dry-run] kolid.json stays as it is\n",
    );
    return installAgents(agents, root, env);
  }

  // First, because it checks every file it would change before it writes one.
  const installed = installAgents(agents, root, env);
  if (installed !== 0) return installed;

  if (!isNew) {
    process.stdout.write("kolid.json stays as it is\n");
  } else {
    const tried = await tryProof(root, planProof(root));
    const code = runInitCommand(root, "proof" in tried ? { proof: tried.proof } : {});
    if (code !== 0) return code;
    process.stdout.write(`  compares with ${readKolidConfig(root)?.baseRef}\n`);
    process.stdout.write("proof" in tried ? `  proof of done runs ${tried.proof.command}\n` : `  ${proofIsOff(tried.why)}`);
  }

  process.stdout.write("\n");
  const healthy = await runDoctorCommand(root);
  if (healthy === 0) process.stdout.write("\nReady. Look at the new files with git status, then commit them.\n");
  return healthy;
}
