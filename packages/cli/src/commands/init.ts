import fs from "node:fs";
import path from "node:path";
import {
  buildDefaultKolidConfig,
  ConfigSafetyError,
  mergeClaudeSettings,
  readSafeJsonObject,
  validateKolidConfig,
  writeFileAtomic,
  type KolidProofConfig,
} from "@kolid/harness";
import { usualBase } from "./graph-paths.js";

export interface RunInitOptions {
  claude?: boolean | undefined;
  /** For a new kolid.json only. */
  proof?: KolidProofConfig | undefined;
}

export function runInitCommand(
  cwd: string = process.cwd(),
  options: RunInitOptions = {},
): number {
  const claudeDir = path.join(cwd, ".claude");
  const settingsPath = path.join(claudeDir, "settings.json");
  const kolidConfigPath = path.join(cwd, "kolid.json");
  const configureClaude = options.claude === true || fs.existsSync(claudeDir);

  try {
    // 1. Validate existing user configs FIRST before writing anything.
    const existingSettings = configureClaude
      ? readSafeJsonObject(settingsPath)
      : { exists: false as const };
    const existingKolid = readSafeJsonObject(kolidConfigPath);

    let nextKolidContent: string | null = null;
    if (existingKolid.exists) {
      const validation = validateKolidConfig(existingKolid.data);
      if (!validation.valid) {
        throw new ConfigSafetyError(
          `Existing kolid.json failed schema validation: ${validation.errors.join("; ")}`,
        );
      }
    } else {
      const defaultConfig = buildDefaultKolidConfig();
      // A base that does not exist would hide committed work from every check.
      const base = usualBase(cwd);
      if (base !== undefined) defaultConfig.baseRef = base;
      if (options.proof !== undefined) defaultConfig.proof = options.proof;
      const validation = validateKolidConfig(defaultConfig);
      if (!validation.valid) {
        throw new ConfigSafetyError(
          `Generated kolid.json failed schema validation: ${validation.errors.join("; ")}`,
        );
      }
      const serialized = `${JSON.stringify(defaultConfig, null, 2)}\n`;
      if (serialized.includes(cwd)) {
        throw new ConfigSafetyError("Refusing to write absolute workspace path into kolid.json");
      }
      nextKolidContent = serialized;
    }

    let nextSettingsContent: string | null = null;
    if (configureClaude) {
      const mergedSettings = mergeClaudeSettings(
        existingSettings.exists ? existingSettings.data : {},
        cwd,
      );
      nextSettingsContent = `${JSON.stringify(mergedSettings, null, 2)}\n`;
    }

    // 2. Commit writes atomically only after every check succeeded.
    if (nextKolidContent !== null) {
      writeFileAtomic(kolidConfigPath, nextKolidContent);
    }
    if (nextSettingsContent !== null) {
      writeFileAtomic(settingsPath, nextSettingsContent);
      process.stdout.write("kolid init: configured kolid.json and .claude/settings.json\n");
    } else {
      process.stdout.write("kolid init: configured kolid.json\n");
    }

    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`kolid init: aborted: ${message}\n`);
    return 1;
  }
}
