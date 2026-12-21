import { pathToFileURL } from "node:url";
import type { KolidPluginConfig } from "@kolid/harness";
import { resolveSafeRepoModulePath } from "@kolid/kernel";
import { parseSarifLog, type SarifLog } from "@kolid/sarif";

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

export async function runCheckerPlugins(
  repoRoot: string,
  files: readonly string[],
  plugins: readonly KolidPluginConfig[],
): Promise<SarifLog[]> {
  const selected = plugins.filter((plugin) => plugin.type === "checker" && plugin.enabled !== false);
  const modules = await Promise.all(selected.map(async (plugin) => ({
    id: plugin.id,
    modulePath: await resolveSafeRepoModulePath(repoRoot, plugin.module),
  })));
  const logs: SarifLog[] = [];
  for (const { id, modulePath } of modules) {
    // Repository plugin specifiers exist only at runtime, so static imports cannot load them.
    const exports: Record<string, unknown> = await import(pathToFileURL(modulePath).href);
    const check = exports["default"] ?? exports["check"];
    if (typeof check !== "function") throw new Error(`Checker plugin "${id}" must export a function`);
    const output: unknown = await check({ repoRoot, files });
    let log: SarifLog;
    try {
      const text = typeof output === "string" ? output : JSON.stringify(output);
      if (typeof text !== "string") throw new Error("missing result");
      log = parseSarifLog(text);
      validateCheckerLog(log);
    } catch (error) {
      const detail = error instanceof Error && !error.message.startsWith("Invalid SARIF") && !error.message.startsWith("Unsupported SARIF")
        ? ` ${error.message}` : "";
      throw new Error(`Checker plugin "${id}" returned invalid SARIF.${detail}`);
    }
    const toolPrefix = `${CHECKER_TOOL_PREFIX}${encodeURIComponent(id)}/`;
    for (const run of log.runs) {
      run.tool.driver.name = toolPrefix + run.tool.driver.name.trim();
    }
    logs.push(log);
  }
  return logs;
}
