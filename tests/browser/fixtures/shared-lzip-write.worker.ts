/// <reference lib="webworker" />

import { serveSharedLzipWriteWorker } from "#src/native/shared.ts";

serveSharedLzipWriteWorker(globalThis);
