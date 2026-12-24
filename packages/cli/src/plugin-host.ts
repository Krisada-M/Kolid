import { pathToFileURL } from "node:url";

/** Runs one checker plugin in a process of its own, so that it cannot stop, stall or speak for Kolid. */
export interface PluginJob {
  modulePath: string;
  input: { repoRoot: string; files: readonly string[] };
}

export type PluginAnswer = { output: string | undefined } | { error: string };

process.once("message", (job: PluginJob) => void run(job));

async function run({ modulePath, input }: PluginJob): Promise<void> {
  let answer: PluginAnswer;
  try {
    // Repository plugin specifiers exist only at runtime, so static imports cannot load them.
    const exports: Record<string, unknown> = await import(pathToFileURL(modulePath).href);
    const check = exports["default"] ?? exports["check"];
    if (typeof check !== "function") throw new Error("must export a function");
    const output: unknown = await check(input);
    answer = { output: typeof output === "string" ? output : JSON.stringify(output) };
  } catch (error) {
    answer = { error: error instanceof Error ? error.message : String(error) };
  }
  // Leaves even if the plugin keeps timers or sockets open.
  process.send?.(answer, () => process.exit(0));
}
