import fs from "node:fs";
import path from "node:path";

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
  };
  protectedPaths?: string[];
  sarif?: {
    baselinePath?: string;
    failOnSeverity?: "error" | "warning";
    tools?: KolidSarifTool[];
  };
  hooks?: {
    preToolBudgetMs?: number;
    postToolBudgetMs?: number;
    stopMaxRetries?: number;
  };
}

const ROOT_KEYS = new Set(["$schema", "version", "baseRef", "cache", "domains", "protectedPaths", "sarif", "hooks"]);
const CACHE_KEYS = new Set(["maxBaseSnapshots", "maxFileBytes", "maxJsonBytes"]);
const DOMAIN_KEYS = new Set(["ts", "rust", "sql", "json"]);
const SARIF_KEYS = new Set(["baselinePath", "failOnSeverity", "tools"]);
const SARIF_TOOL_KEYS = new Set(["name", "command", "enabled"]);
const HOOK_KEYS = new Set(["preToolBudgetMs", "postToolBudgetMs", "stopMaxRetries"]);

const MERGE_CONFLICT_LINE = /^(<{7}(?: |$)|={7}$|>{7}(?: |$))/m;

export const KOLID_PRE_TOOL_COMMAND = "kolid hook pre-tool";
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
): { exists: false } | { exists: true; data: Record<string, unknown> } {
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
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new ConfigSafetyError(`Invalid JSON in ${filePath}: ${detail}`);
  }

  if (!isPlainObject(parsed)) {
    throw new ConfigSafetyError(`Expected top-level JSON object in ${filePath}`);
  }

  return { exists: true, data: parsed };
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
      rust: false,
      sql: false,
      json: true,
    },
    protectedPaths: [
      ".env",
      ".env.*",
      ".kolid/baseline.sarif",
      ".github/workflows/**",
      ".claude/settings.json",
    ],
    sarif: {
      baselinePath: ".kolid/baseline.sarif",
      failOnSeverity: "error",
      tools: [],
    },
    hooks: {
      preToolBudgetMs: 40,
      postToolBudgetMs: 300,
      stopMaxRetries: 2,
    },
  };
}

function hasKolidPreToolHook(entries: unknown[]): boolean {
  for (const entry of entries) {
    if (!isPlainObject(entry) || !Array.isArray(entry.hooks)) continue;
    for (const hook of entry.hooks) {
      if (isPlainObject(hook) && typeof hook.command === "string" && hook.command.includes(KOLID_PRE_TOOL_COMMAND)) {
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

  let preToolUse: unknown[];
  if (hooks.PreToolUse === undefined) {
    preToolUse = [];
  } else if (Array.isArray(hooks.PreToolUse)) {
    preToolUse = [...hooks.PreToolUse];
  } else {
    throw new ConfigSafetyError('Expected "hooks.PreToolUse" in .claude/settings.json to be an array');
  }

  if (!hasKolidPreToolHook(preToolUse)) {
    preToolUse.push({
      matcher: KOLID_PRE_TOOL_MATCHER,
      hooks: [
        {
          type: "command",
          command: KOLID_PRE_TOOL_COMMAND,
        },
      ],
    });
  }

  hooks.PreToolUse = preToolUse;
  result.hooks = hooks;

  // Guard against leaking absolute repo path into committed config
  const serialized = JSON.stringify(result);
  if (serialized.includes(cwd)) {
    throw new ConfigSafetyError("Refusing to write absolute workspace path into .claude/settings.json");
  }

  return result;
}
