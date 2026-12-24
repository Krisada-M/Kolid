import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { ExtractedSource, ExtractWorkers, GitTreeBlob } from "@kolid/store";
import type { ExtractWorkerData } from "./extract-worker.js";

/** Each thread starts its own parsers and reads shared imports again, so small repositories gain nothing. */
const MIN_FILES = 400;
const MAX_WORKERS = 4;
/** Room to leave for each: one takes up to 900 MB in a repository of 7,500 files. */
const BYTES_PER_WORKER = 1024 ** 3;

function workerCount(files: number): number {
  const asked = Number(process.env["KOLID_WORKERS"]);
  if (Number.isInteger(asked) && asked > 0) return asked;
  return files < MIN_FILES ? 1 : Math.min(MAX_WORKERS, availableParallelism(), Math.floor(process.availableMemory() / BYTES_PER_WORKER));
}

/** Undefined when one thread is enough. Plugins run code of their own and stay in the main thread. */
export function startExtractWorkers(root: string, files: number, blobs: readonly GitTreeBlob[]): ExtractWorkers | undefined {
  const size = workerCount(files);
  // The npm bundle keeps this file in a directory of chunks, below the worker.
  const script = ["./extract-worker.js", "../extract-worker.js"].map((p) => new URL(p, import.meta.url)).find((u) => existsSync(fileURLToPath(u)));
  if (size < 2 || script === undefined) return undefined;

  const idle = Array.from({ length: size }, () => new Worker(script, { workerData: { root, blobs: [...blobs] } satisfies ExtractWorkerData }));
  const all = [...idle];
  return {
    size,
    extract: (sources) => {
      const worker = idle.pop();
      if (worker === undefined) throw new Error("More work than workers");
      return new Promise((resolve, reject) => {
        const finish = (): void => {
          worker.off("message", onMessage).off("error", onError).off("exit", onExit);
        };
        const onMessage = (results: Array<ExtractedSource | undefined>): void => {
          finish();
          idle.push(worker);
          resolve(results);
        };
        const onError = (error: Error): void => {
          finish();
          reject(error);
        };
        const onExit = (code: number): void => {
          finish();
          reject(new Error(`An indexing thread stopped with code ${code}`));
        };
        worker.on("message", onMessage).on("error", onError).on("exit", onExit);
        worker.postMessage(sources);
      });
    },
    close: async () => {
      await Promise.all(all.map((w) => w.terminate()));
    },
  };
}
