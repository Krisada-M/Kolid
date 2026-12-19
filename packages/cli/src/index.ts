import { runHookCommand } from "./commands/hook.js";
import { runInitCommand } from "./commands/init.js";

export function runCli(argv: readonly string[], cwd: string = process.cwd()): number {
  const command = argv[0];
  const rest = argv.slice(1);

  switch (command) {
    case "hook":
      return runHookCommand(rest, cwd);
    case "init":
      return runInitCommand(cwd);
    default:
      process.stderr.write(`kolid: unknown command "${command ?? ""}". Available: init, hook\n`);
      return 1;
  }
}
