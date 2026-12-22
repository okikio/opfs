/// <reference lib="webworker" />

import { serveSharedLz4BlockWorker } from "#src/native/shared.ts";

if (!new URL(import.meta.url).searchParams.has("silent")) serveSharedLz4BlockWorker(globalThis);
