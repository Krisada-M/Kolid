import fs from "node:fs";
import path from "node:path";
import { isValidRelativeRepoModulePath } from "@kolid/kernel/path-safety";

export class ConfigSafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigSafetyError";
  }
}

export interface KolidSarifTool {
  name: string;
  command: string;
  enabled?: boolean;
}

export type FileNaming = "camelCase" | "kebab-case" | "snake_case" | "PascalCase";
export const FILE_NAMINGS: readonly FileNaming[] = ["camelCase", "kebab-case", "snake_case", "PascalCase"];

export interface ForbiddenImport {
  from: string;
  to: string;
  /** `import type` counts unless this is true. */
  allowTypeImports?: boolean | undefined;
}

export interface KolidProofConfig {
  /** Test command; `{files}` becomes the affected test files, `{dirs}` their directories. */
  command: string;
  testGlobs?: string[] | undefined;
  /** Which tests `kolid verify` runs: all that reach an edited file (default), or only an edited function. */
  selection?: "file" | "symbol" | undefined;
  /** Small mistakes `kolid verify` puts into a copy of the change to see if the tests notice (default 0). */
  probes?: number | undefined;
  /** When to stop trying more (default 120). */
  probeSeconds?: number | undefined;
}

export interface KolidStyleConfig {
  preset?: "matt-result-clean" | "strict-ts" | "functional" | "custom" | undefined;
  naming?: {
    files?: FileNaming | "any" | undefined;
    /** Later entries win over earlier ones and over `files`. */
    overrides?: Array<{ glob: string; files: FileNaming | "any" }> | undefined;
  } | undefined;
  architecture?: {
    /** Files under `from` must not import files under `to`. */
    forbiddenImports?: ForbiddenImport[] | undefined;
  } | undefined;
  exports?: {
    forbidDefaultExport?: boolean | undefined;
    allowDefaultExportGlobs?: string[] | undefined;
  } | undefined;
  constraints?: {
    forbidAny?: boolean | undefined;
    preferNodeProtocol?: boolean | undefined;
    noConsoleLog?: boolean | undefined;
    maxFileLines?: number | undefined;
    allowAnyInTests?: boolean | undefined;
    maxFunctionLines?: number | undefined;
    maxNesting?: number | undefined;
    maxParams?: number | undefined;
  } | undefined;
}

export interface KolidPluginConfig {
  id: string;
  type: "domain" | "checker";
  module: string;
  enabled?: boolean | undefined;
  /** How long a checker may run, or a domain plugin may take for one file (default 60 and 10). */
  timeoutSeconds?: number | undefined;
}

export interface KolidConfig {
  $schema?: string;
  version: 1;
  baseRef?: string;
  cache?: {
    maxBaseSnapshots?: number;
    maxFileBytes?: number;
    maxJsonBytes?: number;
  };
  domains: {
    ts?: boolean;
    rust?: boolean;
    sql?: boolean;
    json?: boolean;
    go?: boolean;
    python?: boolean;
  };
  protectedPaths?: string[];
  style?: KolidStyleConfig;
  plugins?: KolidPluginConfig[];
  /** Block changes that remove a table or column that code still uses. */
  contracts?: boolean;
  /** Warn when new code repeats a function the repository already has. */
  duplicates?: boolean;
  proof?: KolidProofConfig;
  /** Changes that make checks easier to pass: skipped tests, silenced checks, fewer assertions (default "warn"). */
  standards?: "off" | "warn" | "block";
  sarif?: {
    baselinePath?: string;
    failOnSeverity?: "error" | "warning";
    tools?: KolidSarifTool[];
  };
  hooks?: {
    /** @deprecated Accepted and ignored: the pre-tool hook has no runtime budget to enforce. */
    preToolBudgetMs?: number;
    /** @deprecated Accepted and ignored: the post-tool hook does nothing. */
    postToolBudgetMs?: number;
    stopMaxRetries?: number;
  };
}

const ROOT_KEYS = new Set(["$schema", "version", "baseRef", "cache", "domains", "protectedPaths", "sarif", "hooks", "style", "plugins", "contracts", "duplicates", "proof", "standards"]);
const PLUGIN_KEYS = new Set(["id", "type", "module", "enabled", "timeoutSeconds"]);
const CACHE_KEYS = new Set(["maxBaseSnapshots", "maxFileBytes", "maxJsonBytes"]);
const DOMAIN_KEYS = new Set(["ts", "rust", "sql", "json", "go", "python"]);
const SARIF_KEYS = new Set(["baselinePath", "failOnSeverity", "tools"]);
const SARIF_TOOL_KEYS = new Set(["name", "command", "enabled"]);
const HOOK_KEYS = new Set(["preToolBudgetMs", "postToolBudgetMs", "stopMaxRetries"]);
const STYLE_KEYS = new Set(["preset", "naming", "exports", "constraints", "architecture"]);
const STYLE_NAMING_KEYS = new Set(["files", "overrides"]);
const PROOF_KEYS = new Set(["command", "testGlobs", "selection", "probes", "probeSeconds"]);
const STYLE_EXPORT_KEYS = new Set(["forbidDefaultExport", "allowDefaultExportGlobs"]);
const STYLE_CONSTRAINT_KEYS = new Set(["forbidAny", "preferNodeProtocol", "noConsoleLog", "maxFileLines", "allowAnyInTests", "maxFunctionLines", "maxNesting", "maxParams"]);
const CONSTRAINT_RANGES = { maxFileLines: [20, 5000], maxFunctionLines: [5, 1000], maxNesting: [1, 20], maxParams: [1, 20] } as const;

const MERGE_CONFLICT_LINE = /^(<{7}(?: |$)|={7}$|>{7}(?: |$))/m;

/** The part of the repository the current task may change. Only a person widens or removes it. */
export const SCOPE_FILE = ".kolid/scope.json";

/** A person's word that weaker gate settings are meant. Never committed. */
export const SETTINGS_APPROVAL_FILE = ".kolid/settings-approval.json";

export const KOLID_PRE_TOOL_COMMAND = "kolid hook pre-tool";
export const KOLID_STOP_COMMAND = "kolid hook stop";
export const KOLID_PRE_TOOL_MATCHER = "Edit|Write|MultiEdit|NotebookEdit|Bash";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function rejectUnknownKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, prefix: string, errors: string[]) {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`Unknown property "${prefix}${key}"`);
    }
  }
}

function isIntInRange(value: unknown, min: number, max?: number): boolean {
  if (typeof value !== "number" || !Number.isInteger(value)) return false;
  if (value < min) return false;
  if (max !== undefined && value > max) return false;
  return true;
}

export function validateKolidConfig(
  raw: unknown,
): { valid: true; config: KolidConfig } | { valid: false; errors: string[] } {
  const errors: string[] = [];
  if (!isPlainObject(raw)) {
    return { valid: false, errors: ["Config root must be a JSON object"] };
  }

  rejectUnknownKeys(raw, ROOT_KEYS, "", errors);

  if (raw.$schema !== undefined && typeof raw.$schema !== "string") {
    errors.push('"$schema" must be a string');
  }
  if (raw.version !== 1) {
    errors.push('"version" must be integer 1');
  }
  if (raw.baseRef !== undefined && typeof raw.baseRef !== "string") {
    errors.push('"baseRef" must be a string');
  }

  if (raw.cache !== undefined) {
    if (!isPlainObject(raw.cache)) {
      errors.push('"cache" must be an object');
    } else {
      rejectUnknownKeys(raw.cache, CACHE_KEYS, "cache.", errors);
      if (raw.cache.maxBaseSnapshots !== undefined && !isIntInRange(raw.cache.maxBaseSnapshots, 1, 10)) {
        errors.push('"cache.maxBaseSnapshots" must be an integer between 1 and 10');
      }
      if (raw.cache.maxFileBytes !== undefined && !isIntInRange(raw.cache.maxFileBytes, 65536)) {
        errors.push('"cache.maxFileBytes" must be an integer >= 65536');
      }
      if (raw.cache.maxJsonBytes !== undefined && !isIntInRange(raw.cache.maxJsonBytes, 4096)) {
        errors.push('"cache.maxJsonBytes" must be an integer >= 4096');
      }
    }
  }

  if (!isPlainObject(raw.domains)) {
    errors.push('"domains" is required and must be an object');
  } else {
    rejectUnknownKeys(raw.domains, DOMAIN_KEYS, "domains.", errors);
    for (const key of DOMAIN_KEYS) {
      if (raw.domains[key] !== undefined && typeof raw.domains[key] !== "boolean") {
        errors.push(`"domains.${key}" must be a boolean`);
      }
    }
  }

  if (raw.protectedPaths !== undefined) {
    if (!Array.isArray(raw.protectedPaths) || !raw.protectedPaths.every((p) => typeof p === "string")) {
      errors.push('"protectedPaths" must be an array of strings');
    }
  }

  if (raw.style !== undefined) {
    if (!isPlainObject(raw.style)) {
      errors.push('"style" must be an object');
    } else {
      rejectUnknownKeys(raw.style, STYLE_KEYS, "style.", errors);
      if (
        raw.style.preset !== undefined &&
        raw.style.preset !== "matt-result-clean" &&
        raw.style.preset !== "strict-ts" &&
        raw.style.preset !== "functional" &&
        raw.style.preset !== "custom"
      ) {
        errors.push('"style.preset" must be "matt-result-clean", "strict-ts", "functional", or "custom"');
      }

      if (raw.style.naming !== undefined) {
        if (!isPlainObject(raw.style.naming)) {
          errors.push('"style.naming" must be an object');
        } else {
          rejectUnknownKeys(raw.style.naming, STYLE_NAMING_KEYS, "style.naming.", errors);
          const isNaming = (v: unknown): boolean => v === "any" || (FILE_NAMINGS as readonly unknown[]).includes(v);
          if (raw.style.naming.files !== undefined && !isNaming(raw.style.naming.files)) {
            errors.push('"style.naming.files" must be "camelCase", "kebab-case", "snake_case", "PascalCase", or "any"');
          }
          const overrides = raw.style.naming.overrides;
          if (
            overrides !== undefined &&
            (!Array.isArray(overrides) ||
              !overrides.every((o) => isPlainObject(o) && typeof o.glob === "string" && isNaming(o.files) && Object.keys(o).length === 2))
          ) {
            errors.push('"style.naming.overrides" must be an array of { glob, files }');
          }
        }
      }

      if (raw.style.architecture !== undefined) {
        const arch = raw.style.architecture;
        if (!isPlainObject(arch)) {
          errors.push('"style.architecture" must be an object');
        } else {
          rejectUnknownKeys(arch, new Set(["forbiddenImports"]), "style.architecture.", errors);
          const rules = arch.forbiddenImports;
          const valid = (r: unknown): boolean =>
            isPlainObject(r) &&
            typeof r.from === "string" && r.from !== "" &&
            typeof r.to === "string" && r.to !== "" &&
            (r.allowTypeImports === undefined || typeof r.allowTypeImports === "boolean") &&
            Object.keys(r).every((k) => ["from", "to", "allowTypeImports"].includes(k));
          if (rules !== undefined && (!Array.isArray(rules) || !rules.every(valid))) {
            errors.push('"style.architecture.forbiddenImports" must be an array of { from, to, allowTypeImports? }');
          }
        }
      }

      if (raw.style.exports !== undefined) {
        if (!isPlainObject(raw.style.exports)) {
          errors.push('"style.exports" must be an object');
        } else {
          rejectUnknownKeys(raw.style.exports, STYLE_EXPORT_KEYS, "style.exports.", errors);
          if (raw.style.exports.forbidDefaultExport !== undefined && typeof raw.style.exports.forbidDefaultExport !== "boolean") {
            errors.push('"style.exports.forbidDefaultExport" must be a boolean');
          }
          if (
            raw.style.exports.allowDefaultExportGlobs !== undefined &&
            (!Array.isArray(raw.style.exports.allowDefaultExportGlobs) ||
              !raw.style.exports.allowDefaultExportGlobs.every((glob) => typeof glob === "string"))
          ) {
            errors.push('"style.exports.allowDefaultExportGlobs" must be an array of strings');
          }
        }
      }

      if (raw.style.constraints !== undefined) {
        if (!isPlainObject(raw.style.constraints)) {
          errors.push('"style.constraints" must be an object');
        } else {
          rejectUnknownKeys(raw.style.constraints, STYLE_CONSTRAINT_KEYS, "style.constraints.", errors);
          for (const key of ["forbidAny", "preferNodeProtocol", "noConsoleLog", "allowAnyInTests"] as const) {
            if (raw.style.constraints[key] !== undefined && typeof raw.style.constraints[key] !== "boolean") {
              errors.push(`"style.constraints.${key}" must be a boolean`);
            }
          }
          for (const [key, [min, max]] of Object.entries(CONSTRAINT_RANGES)) {
            const value = raw.style.constraints[key];
            if (value !== undefined && !isIntInRange(value, min, max)) {
              errors.push(`"style.constraints.${key}" must be an integer between ${min} and ${max}`);
            }
          }
        }
      }
    }
  }

  if (raw.plugins !== undefined) {
    if (!Array.isArray(raw.plugins)) {
      errors.push('"plugins" must be an array');
    } else {
      const ids = new Set<string>();
      raw.plugins.forEach((plugin, index) => {
        const prefix = `plugins[${index}]`;
        if (!isPlainObject(plugin)) {
          errors.push(`"${prefix}" must be an object`);
          return;
        }
        rejectUnknownKeys(plugin, PLUGIN_KEYS, `${prefix}.`, errors);
        if (typeof plugin.id !== "string" || plugin.id.trim().length === 0) {
          errors.push(`"${prefix}.id" must be a non-empty string`);
        } else if (ids.has(plugin.id)) {
          errors.push(`Duplicate plugin id at "${prefix}.id"`);
        } else {
          ids.add(plugin.id);
        }
        if (plugin.type !== "domain" && plugin.type !== "checker") {
          errors.push(`"${prefix}.type" must be "domain" or "checker"`);
        }
        if (typeof plugin.module !== "string" || !isValidRelativeRepoModulePath(plugin.module)) {
          errors.push(`"${prefix}.module" must be a relative path inside the repository`);
        }
        if (plugin.enabled !== undefined && typeof plugin.enabled !== "boolean") {
          errors.push(`"${prefix}.enabled" must be a boolean`);
        }
        if (plugin.timeoutSeconds !== undefined && !isIntInRange(plugin.timeoutSeconds, 1, 3600)) {
          errors.push(`"${prefix}.timeoutSeconds" must be an integer from 1 to 3600`);
        }
      });
    }
  }

  if (raw.duplicates !== undefined && typeof raw.duplicates !== "boolean") {
    errors.push('"duplicates" must be a boolean');
  }
  if (raw.contracts !== undefined && typeof raw.contracts !== "boolean") {
    errors.push('"contracts" must be a boolean');
  }

  if (raw.standards !== undefined && raw.standards !== "off" && raw.standards !== "warn" && raw.standards !== "block") {
    errors.push('"standards" must be "off", "warn" or "block"');
  }

  if (raw.proof !== undefined) {
    if (!isPlainObject(raw.proof)) {
      errors.push('"proof" must be an object');
    } else {
      rejectUnknownKeys(raw.proof, PROOF_KEYS, "proof.", errors);
      if (typeof raw.proof.command !== "string" || raw.proof.command.trim() === "") {
        errors.push('"proof.command" must be a non-empty string');
      }
      const globs = raw.proof.testGlobs;
      if (globs !== undefined && (!Array.isArray(globs) || !globs.every((g) => typeof g === "string"))) {
        errors.push('"proof.testGlobs" must be an array of strings');
      }
      for (const [key, max] of [["probes", 200], ["probeSeconds", 3600]] as const) {
        if (raw.proof[key] !== undefined && !isIntInRange(raw.proof[key], 0, max)) errors.push(`"proof.${key}" must be an integer from 0 to ${max}`);
      }
      const selection = raw.proof.selection;
      if (selection !== undefined && selection !== "file" && selection !== "symbol") {
        errors.push('"proof.selection" must be "file" or "symbol"');
      }
    }
  }

  if (raw.sarif !== undefined) {
    if (!isPlainObject(raw.sarif)) {
      errors.push('"sarif" must be an object');
    } else {
      rejectUnknownKeys(raw.sarif, SARIF_KEYS, "sarif.", errors);
      if (raw.sarif.baselinePath !== undefined && typeof raw.sarif.baselinePath !== "string") {
        errors.push('"sarif.baselinePath" must be a string');
      }
      if (
        raw.sarif.failOnSeverity !== undefined &&
        raw.sarif.failOnSeverity !== "error" &&
        raw.sarif.failOnSeverity !== "warning"
      ) {
        errors.push('"sarif.failOnSeverity" must be "error" or "warning"');
      }
      if (raw.sarif.tools !== undefined) {
        if (!Array.isArray(raw.sarif.tools)) {
          errors.push('"sarif.tools" must be an array');
        } else {
          raw.sarif.tools.forEach((tool, index) => {
            if (!isPlainObject(tool)) {
              errors.push(`"sarif.tools[${index}]" must be an object`);
              return;
            }
            rejectUnknownKeys(tool, SARIF_TOOL_KEYS, `sarif.tools[${index}].`, errors);
            if (typeof tool.name !== "string") errors.push(`"sarif.tools[${index}].name" must be a string`);
            if (typeof tool.command !== "string") errors.push(`"sarif.tools[${index}].command" must be a string`);
            if (tool.enabled !== undefined && typeof tool.enabled !== "boolean") {
              errors.push(`"sarif.tools[${index}].enabled" must be a boolean`);
            }
          });
        }
      }
    }
  }

  if (raw.hooks !== undefined) {
    if (!isPlainObject(raw.hooks)) {
      errors.push('"hooks" must be an object');
    } else {
      rejectUnknownKeys(raw.hooks, HOOK_KEYS, "hooks.", errors);
      if (raw.hooks.preToolBudgetMs !== undefined && !isIntInRange(raw.hooks.preToolBudgetMs, 10, 100)) {
        errors.push('"hooks.preToolBudgetMs" must be an integer between 10 and 100');
      }
      if (raw.hooks.postToolBudgetMs !== undefined && !isIntInRange(raw.hooks.postToolBudgetMs, 50, 1000)) {
        errors.push('"hooks.postToolBudgetMs" must be an integer between 50 and 1000');
      }
      if (raw.hooks.stopMaxRetries !== undefined && !isIntInRange(raw.hooks.stopMaxRetries, 1, 3)) {
        errors.push('"hooks.stopMaxRetries" must be an integer between 1 and 3');
      }
    }
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return { valid: true, config: raw as unknown as KolidConfig };
}

export function hasMergeConflictMarkers(content: string): boolean {
  return MERGE_CONFLICT_LINE.test(content);
}

export function assertNotSymlink(filePath: string): fs.Stats | null {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink()) {
      throw new ConfigSafetyError(`Refusing to touch symlink: ${filePath}`);
    }
    return stat;
  } catch (err) {
    if (err instanceof ConfigSafetyError) throw err;
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    throw err;
  }
}

export function readSafeJsonObject(
  filePath: string,
): { exists: false } | { exists: true; data: Record<string, unknown>; source: string } {
  const stat = assertNotSymlink(filePath);
  if (!stat) return { exists: false };

  if (!stat.isFile()) {
    throw new ConfigSafetyError(`Refusing to modify non-regular file: ${filePath}`);
  }

  const raw = fs.readFileSync(filePath, "utf8");
  if (hasMergeConflictMarkers(raw)) {
    throw new ConfigSafetyError(`Merge conflict markers detected in ${filePath}; aborting without changes.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new ConfigSafetyError(`Invalid JSON in ${filePath}`);
  }

  if (!isPlainObject(parsed)) {
    throw new ConfigSafetyError(`Expected top-level JSON object in ${filePath}`);
  }

  return { exists: true, data: parsed, source: raw };
}

export function readKolidConfig(cwd: string): KolidConfig | undefined {
  const filePath = path.join(cwd, "kolid.json");
  const raw = readSafeJsonObject(filePath);
  if (!raw.exists) return undefined;
  const validation = validateKolidConfig(raw.data);
  if (!validation.valid) throw new ConfigSafetyError(`Invalid ${filePath}: ${validation.errors.join("; ")}`);
  return validation.config;
}

export function writeFileAtomic(filePath: string, content: string): void {
  assertNotSymlink(filePath);
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  fs.mkdirSync(dir, { recursive: true });

  let existingMode: number | undefined;
  try {
    existingMode = fs.statSync(filePath).mode & 0o777;
  } catch (err) {
    if (
      !(
        typeof err === "object" &&
        err !== null &&
        "code" in err &&
        (err as { code?: unknown }).code === "ENOENT"
      )
    ) {
      throw err;
    }
  }

  const tmpPath = path.join(dir, `.${base}.kolid-tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, content, {
      encoding: "utf8",
      flag: "wx",
      ...(existingMode !== undefined ? { mode: existingMode } : {}),
    });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup error to preserve original error
    }
    throw err;
  }
}

export function buildDefaultStyleConfig(): KolidStyleConfig {
  return {
    preset: "matt-result-clean",
    naming: { files: "camelCase" },
    exports: {
      forbidDefaultExport: true,
      allowDefaultExportGlobs: ["**/page.*", "**/layout.*", "**/route.*", "**/*.config.*"],
    },
    constraints: {
      forbidAny: true,
      preferNodeProtocol: true,
      noConsoleLog: true,
      maxFileLines: 500,
      allowAnyInTests: true,
    },
  };
}

export function buildDefaultKolidConfig(): KolidConfig {
  return {
    $schema: "./kolid.schema.json",
    version: 1,
    baseRef: "origin/main",
    cache: {
      maxBaseSnapshots: 3,
      maxFileBytes: 2097152,
      maxJsonBytes: 524288,
    },
    domains: {
      ts: true,
      rust: true,
      sql: true,
      json: true,
      go: true,
      python: true,
    },
    protectedPaths: [
      ".env",
      ".env.*",
      ".kolid/baseline.sarif",
      ".github/workflows/**",
      ".claude/settings.json",
    ],
    contracts: true,
    duplicates: true,
    sarif: {
      baselinePath: ".kolid/baseline.sarif",
      failOnSeverity: "error",
      tools: [],
    },
    hooks: {
      stopMaxRetries: 2,
    },
  };
}

function hasKolidHook(entries: unknown[], command: string): boolean {
  for (const entry of entries) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) continue;
    for (const hook of entry.hooks) {
      if (isPlainObject(hook) && typeof hook.command === "string" && hook.command.includes(command)) {
        return true;
      }
    }
  }
  return false;
}

export function mergeClaudeSettings(existing: Record<string, unknown>, cwd: string): Record<string, unknown> {
  const result: Record<string, unknown> = { ...existing };

  let hooks: Record<string, unknown>;
  if (result.hooks === undefined) {
    hooks = {};
  } else if (isPlainObject(result.hooks)) {
    hooks = { ...result.hooks };
  } else {
    throw new ConfigSafetyError('Expected "hooks" in .claude/settings.json to be a JSON object');
  }

  const register = (event: "PreToolUse" | "Stop", command: string, matcher?: string): void => {
    const current = hooks[event];
    if (current !== undefined && !Array.isArray(current)) {
      throw new ConfigSafetyError(`Expected "hooks.${event}" in .claude/settings.json to be an array`);
    }
    const entries: unknown[] = [...(current ?? [])];
    if (!hasKolidHook(entries, command)) {
      entries.push({ ...(matcher === undefined ? {} : { matcher }), hooks: [{ type: "command", command }] });
    }
    hooks[event] = entries;
  };
  register("PreToolUse", KOLID_PRE_TOOL_COMMAND, KOLID_PRE_TOOL_MATCHER);
  // Without this one, nothing checks the work when the agent says it is done.
  register("Stop", KOLID_STOP_COMMAND);

  result.hooks = hooks;

  // Guard against leaking absolute repo path into committed config
  const serialized = JSON.stringify(result);
  if (serialized.includes(cwd)) {
    throw new ConfigSafetyError("Refusing to write absolute workspace path into .claude/settings.json");
  }

  return result;
}
