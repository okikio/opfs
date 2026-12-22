/// <reference lib="webworker" />

import { serveSharedSnappyWorker } from "#src/native/shared.ts";

serveSharedSnappyWorker(globalThis);
