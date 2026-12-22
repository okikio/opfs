/// <reference lib="webworker" />

import { serveSharedLzipWorker } from "#src/native/shared.ts";

serveSharedLzipWorker(globalThis);
