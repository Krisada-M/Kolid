/** The simplest gate: run the whole test suite when the agent stops, at most twice in a row per session. */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const [stateFile, command] = process.argv.slice(2);
const { cwd } = JSON.parse(readFileSync(0, "utf8"));
const blocked = existsSync(stateFile) ? Number(readFileSync(stateFile, "utf8")) : 0;
if (blocked >= 2) process.exit(0);
const run = spawnSync(command, { cwd, shell: true, encoding: "utf8", timeout: 300_000 });
if (run.status === 0) process.exit(0);
writeFileSync(stateFile, String(blocked + 1));
process.stderr.write(`The test suite fails. Fix it before you stop.\n${`${run.stdout}${run.stderr}`.slice(-4000)}\n`);
process.exit(2);
