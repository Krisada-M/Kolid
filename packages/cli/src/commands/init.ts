import path from "node:path";
import {
  buildDefaultKolidConfig,
  ConfigSafetyError,
  mergeClaudeSettings,
  readSafeJsonObject,
  validateKolidConfig,
  writeFileAtomic,
} from "@kolid/harness";

export function runInitCommand(cwd: string = process.cwd()): number {
  const settingsPath = path.join(cwd, ".claude", "settings.json");
  const kolidConfigPath = path.join(cwd, "kolid.json");

  try {
    // 1. Validate existing user configs FIRST before writing anything.
    const existingSettings = readSafeJsonObject(settingsPath);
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

    const mergedSettings = mergeClaudeSettings(existingSettings.exists ? existingSettings.data : {}, cwd);
    const nextSettingsContent = `${JSON.stringify(mergedSettings, null, 2)}\n`;

    // 2. Commit writes atomically only after every check succeeded.
    if (nextKolidContent !== null) {
      writeFileAtomic(kolidConfigPath, nextKolidContent);
    }
    writeFileAtomic(settingsPath, nextSettingsContent);

    process.stdout.write("kolid init: configured kolid.json and .claude/settings.json\n");
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`kolid init: aborted: ${message}\n`);
    return 1;
  }
}
