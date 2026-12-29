import { ConfigSafetyError } from "@kolid/harness/config-safety";
import type { RunCheckOutcome } from "./commands/check.js";
import { runHookCommand } from "./commands/hook.js";

/** Unsafe or invalid kolid.json exits 2 so callers can tell it apart from blocking findings (exit 1). */
function reportConfigError(command: string, error: ConfigSafetyError): 2 {
  process.stderr.write(`kolid ${command}: ${error.message.replaceAll("\n", " ")}\n`);
  return 2;
}

function getFlagValue(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

export async function runCli(
  argv: readonly string[],
  cwd: string = process.cwd(),
): Promise<number> {
  const command = argv[0];
  const rest = argv.slice(1);
  if (command === "hook") return runHookCommand(rest, cwd);
  const delimiter = rest.indexOf("--");
  const pluginFlag = rest.indexOf("--allow-plugins");
  const allowPlugins = pluginFlag >= 0 && (delimiter < 0 || pluginFlag < delimiter);

  try {
    return await runCommand(command, rest, cwd, delimiter, allowPlugins);
  } catch (error) {
    if (error instanceof ConfigSafetyError) return reportConfigError(command ?? "", error);
    const debug = process.env["KOLID_DEBUG"] === "1";
    process.stderr.write(`kolid ${command ?? ""}: ${error instanceof Error ? (debug ? error.stack : error.message) : String(error)}\n`);
    return 1;
  }
}

async function runCommand(
  command: string | undefined,
  rest: readonly string[],
  cwd: string,
  delimiter: number,
  allowPlugins: boolean,
): Promise<number> {
  switch (command) {
    case "--version":
    case "version": {
      const { kolidVersion } = await import("./version.js");
      process.stdout.write(`${kolidVersion()}\n`);
      return 0;
    }
    case "init": {
      const { runInitCommand } = await import("./commands/init.js");
      return runInitCommand(cwd, { claude: rest.includes("--claude") });
    }
    case "index": {
      const { runIndexCommand } = await import("./commands/index-cmd.js");
      const noProgress = rest.includes("--no-progress") || rest.includes("--quiet");
      const out = await runIndexCommand(cwd, { progress: !noProgress, allowPlugins });
      process.stdout.write(out.stdout);
      return out.exitCode;
    }
    case "impact": {
      const target = rest.find((arg, index) => arg !== "--" &&
        (arg !== "--allow-plugins" || (delimiter >= 0 && index > delimiter)));
      if (!target) {
        process.stderr.write("Usage: kolid impact <symbol-or-path> [--allow-plugins]\n");
        return 1;
      }
      const { runImpactCommand } = await import("./commands/query-cmds.js");
      const out = await runImpactCommand(cwd, target, { allowPlugins });
      process.stdout.write(out.stdout);
      return out.exitCode;
    }
    case "diff": {
      const { runDiffCommand } = await import("./commands/query-cmds.js");
      const out = await runDiffCommand(cwd, { allowPlugins });
      process.stdout.write(out.stdout);
      return out.exitCode;
    }
    case "status": {
      const unknown = rest.filter((arg) => arg !== "--coverage" && arg !== "--json");
      if (unknown.length > 0) {
        process.stderr.write(`kolid status: unknown option "${unknown[0]}". Usage: kolid status [--coverage] [--json]\n`);
        return 1;
      }
      const { runStatusCommand } = await import("./commands/query-cmds.js");
      const out = await runStatusCommand(cwd, {
        coverage: rest.includes("--coverage"),
        json: rest.includes("--json"),
      });
      process.stdout.write(out.stdout);
      return out.exitCode;
    }
    case "mcp": {
      const httpIdx = rest.indexOf("--http");
      const http = httpIdx >= 0;
      let port: number | undefined;
      if (http) {
        const nextArg = rest[httpIdx + 1];
        if (nextArg !== undefined && !nextArg.startsWith("-")) {
          const parsed = Number(nextArg);
          if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
            process.stderr.write(`kolid mcp: invalid port "${nextArg}"\n`);
            return 1;
          }
          port = parsed;
        }
      }
      const { runMcpCommand } = await import("./commands/query-cmds.js");
      await runMcpCommand(cwd, { http, port });
      return 0;
    }
    case "check": {
      const { runCheckCommand } = await import("./commands/check.js");
      let baselinePath: string | undefined;
      let severity: string | undefined;
      let ratchet = false;
      let updateBaseline = false;
      let allowCheckerPlugins = false;
      let allowSettingsChange = false;
      const inputSarifPaths: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === "--") break;
        if (arg === "--baseline") {
          const value = rest[++i];
          baselinePath ??= value;
        } else if (arg === "--fail-on") {
          const value = rest[++i];
          severity ??= value;
        } else if (arg === "--input") {
          const value = rest[++i];
          if (value) inputSarifPaths.push(value);
        } else if (arg === "--ratchet") ratchet = true;
        else if (arg === "--update-baseline") updateBaseline = true;
        else if (arg === "--allow-plugins") allowCheckerPlugins = true;
        else if (arg === "--allow-settings-change") allowSettingsChange = true;
      }
      const out: RunCheckOutcome = await runCheckCommand({
        cwd,
        baselinePath: baselinePath ?? ".kolid/baseline.sarif",
        failOnSeverity: severity === "error" || severity === "warning" ? severity : undefined,
        ratchet,
        updateBaseline,
        allowPlugins: allowCheckerPlugins,
        allowSettingsChange,
        inputSarifPaths: inputSarifPaths.length > 0 ? inputSarifPaths : undefined,
        graphFindings: async (config) => (await import("./commands/gate-graph.js")).auditGraph(cwd, config),
      });
      if (out.stdout.length > 0) process.stdout.write(out.stdout);
      if (out.stderr.length > 0) process.stderr.write(out.stderr);
      return out.exitCode;
    }
    case "style": {
      const { runStyleInitCommand, runStyleCheckCommand } = await import("./commands/style.js");
      try {
        if (rest[0] === "init") return runStyleInitCommand(cwd, { force: rest.includes("--force") });
        if (rest[0] === "check") {
          const severity = getFlagValue(rest, "--fail-on");
          return await runStyleCheckCommand(cwd, {
            baselinePath: getFlagValue(rest, "--baseline"),
            failOnSeverity: severity === "error" || severity === "warning" ? severity : undefined,
            ratchet: rest.includes("--ratchet"),
            updateBaseline: rest.includes("--update-baseline"),
          });
        }
        if (rest[0] === "learn") {
          const { runStyleLearnCommand } = await import("./commands/style-learn.js");
          const accept = rest.flatMap((arg, i) => (rest[i - 1] === "--accept" ? [arg] : []));
          return await runStyleLearnCommand(cwd, { accept, json: rest.includes("--json") });
        }
        process.stderr.write("Usage: kolid style <init|check|learn>\n");
      } catch (error) {
        if (error instanceof ConfigSafetyError) return reportConfigError("style", error);
        process.stderr.write(`kolid style: ${error instanceof Error ? error.message : String(error)}\n`);
      }
      return 1;
    }
    // Internal: the Stop hook reads this from a separate process.
    case "graph-findings": {
      const [{ auditGraph }, { readKolidConfig }] = await Promise.all([import("./commands/gate-graph.js"), import("@kolid/harness")]);
      const config = readKolidConfig(cwd);
      process.stdout.write(JSON.stringify(config === undefined ? [] : await auditGraph(cwd, config)));
      return 0;
    }
    case "affected": {
      const { runAffectedCommand } = await import("./commands/proof.js");
      return runAffectedCommand(cwd, { json: rest.includes("--json"), byFile: rest.includes("--by-file") });
    }
    case "verify": {
      const { runVerifyCommand, probeCount } = await import("./commands/proof.js");
      return runVerifyCommand(cwd, { probe: probeCount(rest) });
    }
    case "plugin": {
      const { runPluginCommand } = await import("./commands/plugin.js");
      return runPluginCommand(rest, cwd);
    }
    case "baseline": {
      if (rest[0] === "merge") {
        const { runBaselineMergeCommand } = await import("./commands/baseline.js");
        const out = await runBaselineMergeCommand(rest.slice(1));
        if (out.stderr.length > 0) process.stderr.write(out.stderr);
        return out.exitCode;
      }
      process.stderr.write("Usage: kolid baseline merge <base> <ours> <theirs> [path]\n");
      return 1;
    }
    case "scope": {
      const { runScopeCommand } = await import("./commands/scope.js");
      return runScopeCommand(rest, cwd);
    }
    case "settings": {
      const { runSettingsCommand } = await import("./commands/settings.js");
      return runSettingsCommand(rest, cwd);
    }
    case "doctor": {
      const { runDoctorCommand } = await import("./commands/doctor.js");
      return runDoctorCommand(cwd);
    }
    case "setup": {
      const { runSetupCommand } = await import("./commands/setup.js");
      return runSetupCommand(rest, cwd);
    }
    default:
      process.stderr.write(
        `kolid: unknown command "${command ?? ""}". Available: init, hook, index, impact, diff, status, mcp, check, affected, verify, scope, settings, style, plugin, baseline, setup, doctor\n`,
      );
      return 1;
  }
}
