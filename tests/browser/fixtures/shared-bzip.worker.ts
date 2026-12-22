/// <reference lib="webworker" />

import { serveSharedBzipWorker } from "#src/native/shared.ts";

if (!new URL(import.meta.url).searchParams.has("silent")) serveSharedBzipWorker(globalThis);
