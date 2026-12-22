/// <reference lib="webworker" />

import { serveSharedLz4EncodeWorker } from "#src/native/shared.ts";

if (!new URL(import.meta.url).searchParams.has("silent")) serveSharedLz4EncodeWorker(globalThis);
