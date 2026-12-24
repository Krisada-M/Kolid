import { parentPort, workerData } from "node:worker_threads";
import { createCommitExtractor, type GitTreeBlob } from "@kolid/store";
import { createDefaultDomainRegistry } from "./commands/index-cmd.js";

export interface ExtractWorkerData {
  root: string;
  blobs: GitTreeBlob[];
}

const { root, blobs } = workerData as ExtractWorkerData;
const registry = await createDefaultDomainRegistry({ cwd: root, allowPlugins: false });
const extract = createCommitExtractor(root, blobs, (ctx) => registry.extractFile(ctx));

parentPort?.on("message", (sources: GitTreeBlob[]) => {
  // A rejection ends the thread, which the pool reports as an error.
  void extract(sources).then((results) => parentPort?.postMessage(results));
});
