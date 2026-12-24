import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { KolidPluginConfig } from "@kolid/harness";
import { resolveSafeRepoModulePath } from "@kolid/kernel";
import { parseSarifLog, type SarifLog } from "@kolid/sarif";
import type { PluginAnswer, PluginJob } from "../plugin-host.js";

export const CHECKER_TOOL_PREFIX = "kolid-plugin/";

function object(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, where: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${where} must be an array`);
  return value;
}

function optionalString(value: unknown, where: string): void {
  if (value !== undefined && typeof value !== "string") throw new Error(`${where} must be a string`);
}

function validateLocations(value: unknown, where: string): void {
  for (const [index, raw] of array(value, where).entries()) {
    const label = `${where}[${index}]`;
    const location = object(raw, label);
    if (location["logicalLocations"] !== undefined) {
      for (const [position, rawLogical] of array(location["logicalLocations"], `${label}.logicalLocations`).entries()) {
        const logical = object(rawLogical, `${label}.logicalLocations[${position}]`);
        optionalString(logical["name"], `${label}.logicalLocations[${position}].name`);
        optionalString(logical["fullyQualifiedName"], `${label}.logicalLocations[${position}].fullyQualifiedName`);
      }
    }
    if (location["physicalLocation"] === undefined) continue;
    const physical = object(location["physicalLocation"], `${label}.physicalLocation`);
    if (physical["artifactLocation"] !== undefined) {
      const artifact = object(physical["artifactLocation"], `${label}.physicalLocation.artifactLocation`);
      optionalString(artifact["uri"], `${label}.physicalLocation.artifactLocation.uri`);
    }
    if (physical["region"] !== undefined) {
      const region = object(physical["region"], `${label}.physicalLocation.region`);
      for (const field of ["startLine", "endLine"]) {
        const line = region[field];
        if (line !== undefined && (typeof line !== "number" || !Number.isSafeInteger(line) || line < 1)) {
          throw new Error(`${label}.physicalLocation.region.${field} must be a positive integer`);
        }
      }
      if (region["snippet"] !== undefined) {
        const snippet = object(region["snippet"], `${label}.physicalLocation.region.snippet`);
        optionalString(snippet["text"], `${label}.physicalLocation.region.snippet.text`);
      }
    }
  }
}

function validateCheckerLog(log: SarifLog): void {
  for (const [runIndex, raw] of log.runs.entries()) {
    const where = `runs[${runIndex}]`;
    const run = object(raw, where);
    const tool = object(run["tool"], `${where}.tool`);
    const driver = object(tool["driver"], `${where}.tool.driver`);
    if (typeof driver["name"] !== "string" || driver["name"].trim() === "") {
      throw new Error(`${where}.tool.driver.name must be a nonempty string`);
    }
    if (run["results"] === undefined) continue;
    for (const [resultIndex, rawResult] of array(run["results"], `${where}.results`).entries()) {
      const label = `${where}.results[${resultIndex}]`;
      const result = object(rawResult, label);
      optionalString(result["ruleId"], `${label}.ruleId`);
      const level = result["level"];
      if (level !== undefined && level !== "error" && level !== "warning" && level !== "note" && level !== "none") {
        throw new Error(`${label}.level must be a SARIF severity`);
      }
      const message = object(result["message"], `${label}.message`);
      optionalString(message["text"], `${label}.message.text`);
      optionalString(message["markdown"], `${label}.message.markdown`);
      optionalString(message["id"], `${label}.message.id`);
      if (message["text"] === undefined && message["markdown"] === undefined && message["id"] === undefined) {
        throw new Error(`${label}.message must have text, markdown, or id`);
      }
      if (result["locations"] !== undefined) validateLocations(result["locations"], `${label}.locations`);
      if (result["partialFingerprints"] !== undefined) {
        const prints = object(result["partialFingerprints"], `${label}.partialFingerprints`);
        for (const value of Object.values(prints)) {
          if (typeof value !== "string") throw new Error(`${label}.partialFingerprints values must be strings`);
        }
      }
    }
  }
}

const DEFAULT_TIMEOUT_SECONDS = 60;

function hostScript(): string {
  // The npm bundle keeps this file in a directory of chunks, below the host.
  const found = ["../plugin-host.js", "../../plugin-host.js"].map((p) => fileURLToPath(new URL(p, import.meta.url))).find(existsSync);
  if (found === undefined) throw new Error("Kolid is installed incompletely: plugin-host.js is missing");
  return found;
}

/** What the plugin returned, as text. Rejects when it fails, leaves without an answer, or takes too long. */
function askPlugin(id: string, job: PluginJob, timeoutSeconds: number): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    // What a plugin prints goes to stderr: stdout belongs to the command, and some agents parse it.
    const child = fork(hostScript(), [], { stdio: ["ignore", 2, 2, "ipc"], execArgv: [] });
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };
    const fail = (why: string): void => settle(() => reject(new Error(`Checker plugin "${id}" ${why}`)));
    const timer = setTimeout(() => {
      fail(`did not finish in ${timeoutSeconds} s. Raise "timeoutSeconds" in kolid.json if it needs longer.`);
      child.kill("SIGKILL");
    }, timeoutSeconds * 1000);
    child.once("message", (answer: PluginAnswer) => {
      if ("error" in answer) fail(answer.error.startsWith("must export") ? answer.error : `failed: ${answer.error}`);
      else settle(() => resolve(answer.output));
    });
    child.once("error", (error) => fail(`could not start: ${error.message}`));
    child.once("exit", (code, signal) => fail(`stopped (${signal ?? `exit ${code}`}) without an answer.`));
    child.send(job);
  });
}

function toLog(id: string, output: string | undefined): SarifLog {
  let log: SarifLog;
  try {
    if (output === undefined) throw new Error("missing result");
    log = parseSarifLog(output);
    validateCheckerLog(log);
  } catch (error) {
    const detail = error instanceof Error && !error.message.startsWith("Invalid SARIF") && !error.message.startsWith("Unsupported SARIF")
      ? ` ${error.message}` : "";
    throw new Error(`Checker plugin "${id}" returned invalid SARIF.${detail}`);
  }
  for (const run of log.runs) run.tool.driver.name = `${CHECKER_TOOL_PREFIX}${encodeURIComponent(id)}/${run.tool.driver.name.trim()}`;
  return log;
}

/** Fails when any plugin does: a check that did not run must not look like one that passed. */
export async function runCheckerPlugins(
  repoRoot: string,
  files: readonly string[],
  plugins: readonly KolidPluginConfig[],
): Promise<SarifLog[]> {
  const selected = plugins.filter((plugin) => plugin.type === "checker" && plugin.enabled !== false);
  const jobs = await Promise.all(selected.map(async ({ id, module, timeoutSeconds }) => ({
    id,
    modulePath: await resolveSafeRepoModulePath(repoRoot, module),
    seconds: timeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS,
  })));
  return Promise.all(jobs.map(async ({ id, modulePath, seconds }) =>
    toLog(id, await askPlugin(id, { modulePath, input: { repoRoot, files } }, seconds))));
}
