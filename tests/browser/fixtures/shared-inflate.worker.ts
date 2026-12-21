/// <reference lib="webworker" />

import { serveSharedDeflateWorker } from "#src/native/shared.ts";

if (!new URL(import.meta.url).searchParams.has("silent")) serveSharedDeflateWorker(globalThis);
