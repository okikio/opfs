/// <reference lib="webworker" />

import { serveSharedXzWorker } from "#src/native/shared.ts";

const mode = new URL(import.meta.url).searchParams.get("mode");
if (mode === "early") {
  // A Worker reply without a committed shared result must never publish destination bytes.
  globalThis.addEventListener("message", ({ data }) => {
    globalThis.postMessage({ index: data.index, status: 0 });
  }, { once: true });
} else if (mode !== "silent") serveSharedXzWorker(globalThis);
