/// <reference lib="webworker" />

import { serveSharedLz4Worker } from "#src/native/shared.ts";

if (!new URL(import.meta.url).searchParams.has("silent")) serveSharedLz4Worker(globalThis);
