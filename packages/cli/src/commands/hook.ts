import fs from "node:fs";
import path from "node:path";
import { DEFAULT_PROTECTED_PATHS, evaluatePreToolUse } from "@kolid/harness";

function loadProtectedPaths(cwd: string): readonly string[] {
  const configPath = path.join(cwd, "kolid.json");
  try {
    if (!fs.existsSync(configPath)) return DEFAULT_PROTECTED_PATHS;
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as unknown;
    if (
      typeof raw === "object" &&
      raw !== null &&
      "protectedPaths" in raw &&
      Array.isArray((raw as { protectedPaths: unknown }).protectedPaths)
    ) {
      const list = (raw as { protectedPaths: unknown[] }).protectedPaths;
      if (list.every((item): item is string => typeof item === "string")) {
        return [...new Set([...DEFAULT_PROTECTED_PATHS, ...list])];
      }
    }
  } catch {
    return DEFAULT_PROTECTED_PATHS;
  }
  return DEFAULT_PROTECTED_PATHS;
}

export function runHookCommand(args: readonly string[], cwd: string = process.cwd()): number {
  const event = args[0];

  if (event === "pre-tool") {
    let rawInput = "";
    try {
      rawInput = fs.readFileSync(0, "utf8");
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`kolid hook pre-tool: failed to read stdin: ${detail}\n`);
      return 2;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawInput);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      process.stderr.write(`kolid hook pre-tool: invalid JSON payload: ${detail}\n`);
      return 2;
    }

    const protectedPaths = loadProtectedPaths(cwd);
    const decision = evaluatePreToolUse(payload, { cwd, protectedPaths });
    if (!decision.allow) {
      process.stderr.write(`kolid hook pre-tool: ${decision.reason ?? "blocked"}\n`);
    }
    return decision.exitCode;
  }

  process.stderr.write(`kolid hook: unsupported event "${event ?? ""}"\n`);
  return 1;
}
