import { parentPort } from "node:worker_threads";

// Runs resolveTypes in a worker with its own heap, so a pathological repository exhausts the worker's memory
// limit instead of the host process. The worker file is compiled alongside type-resolve.ts; at runtime it imports
// whichever flavour of the module it was loaded as (.ts under the test runner, .js from dist). The worker is
// pooled by the caller, so it serves a loop of jobs and its parsed lib-file cache stays warm.
const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
const { resolveTypes } = (await import(new URL(`./type-resolve${ext}`, import.meta.url).href)) as typeof import("./type-resolve.js");

parentPort!.on("message", (data: { files: { path: string; text: string }[]; configs: [string, string][]; limits: import("./type-resolve.js").TypeLimits }) => {
  parentPort!.postMessage(resolveTypes(data.files, new Map(data.configs), data.limits));
});
