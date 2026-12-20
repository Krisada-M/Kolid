import { runHookCommand } from "./commands/hook.js";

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

  switch (command) {
    case "hook":
      return runHookCommand(rest, cwd);
    case "init": {
      const { runInitCommand } = await import("./commands/init.js");
      return runInitCommand(cwd, { claude: rest.includes("--claude") });
    }
    case "index": {
      const { runIndexCommand } = await import("./commands/index-cmd.js");
      const noProgress = rest.includes("--no-progress") || rest.includes("--quiet");
      const out = await runIndexCommand(cwd, { progress: !noProgress });
      process.stdout.write(out.stdout);
      return out.exitCode;
    }
    case "impact": {
      const target = rest[0];
      if (!target) {
        process.stderr.write("Usage: kolid impact <symbol-or-path>\n");
        return 1;
      }
      const { runImpactCommand } = await import("./commands/query-cmds.js");
      const out = await runImpactCommand(cwd, target);
      process.stdout.write(out.stdout);
      return out.exitCode;
    }
    case "diff": {
      const { runDiffCommand } = await import("./commands/query-cmds.js");
      const out = await runDiffCommand(cwd);
      process.stdout.write(out.stdout);
      return out.exitCode;
    }
    case "status": {
      const { runStatusCommand } = await import("./commands/query-cmds.js");
      const out = await runStatusCommand(cwd);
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
      const baselinePath = getFlagValue(rest, "--baseline") ?? ".kolid/baseline.sarif";
      const severityRaw = getFlagValue(rest, "--fail-on");
      const failOnSeverity =
        severityRaw === "error" || severityRaw === "warning" ? severityRaw : undefined;
      const inputSarifPaths: string[] = [];
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === "--input" && rest[i + 1]) {
          inputSarifPaths.push(rest[i + 1]!);
          i++;
        }
      }
      const out = await runCheckCommand({
        cwd,
        baselinePath,
        failOnSeverity,
        ratchet: rest.includes("--ratchet"),
        updateBaseline: rest.includes("--update-baseline"),
        inputSarifPaths: inputSarifPaths.length > 0 ? inputSarifPaths : undefined,
      });
      if (out.stdout.length > 0) process.stdout.write(out.stdout);
      if (out.stderr.length > 0) process.stderr.write(out.stderr);
      return out.exitCode;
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
    case "setup": {
      const { runSetupCommand } = await import("./commands/setup.js");
      return runSetupCommand(rest, cwd);
    }
    default:
      process.stderr.write(
        `kolid: unknown command "${command ?? ""}". Available: init, hook, index, impact, diff, status, mcp, check, baseline, setup\n`,
      );
      return 1;
  }
}
