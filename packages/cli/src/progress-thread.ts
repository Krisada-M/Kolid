import { writeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
import type { IndexProgressEvent } from "@kolid/store";
import { createIndexProgressRenderer } from "./commands/progress.js";

export interface ProgressThreadData {
  fd: number;
  columns: number | undefined;
  /** 1 asks the thread to stop drawing; it answers with 2. */
  state: SharedArrayBuffer;
}

export type ProgressMessage = { event: IndexProgressEvent; columns: number | undefined };

const data = workerData as ProgressThreadData;
const state = new Int32Array(data.state);
const terminal = {
  isTTY: true,
  columns: data.columns,
  // Straight to the terminal: a thread's own stderr passes through the main thread, which may be busy.
  write(chunk: string): boolean {
    try {
      writeSync(data.fd, chunk);
    } catch {
      // A terminal that cannot take a frame now gets the next one.
    }
    return true;
  },
};
const renderer = createIndexProgressRenderer({ stream: terminal });

const watch = setInterval(() => {
  if (Atomics.load(state, 0) !== 1) return;
  clearInterval(watch);
  renderer.stop();
  Atomics.store(state, 0, 2);
  Atomics.notify(state, 0);
  parentPort?.close();
}, 10);

parentPort?.on("message", ({ event, columns }: ProgressMessage) => {
  terminal.columns = columns;
  renderer.update(event);
});
