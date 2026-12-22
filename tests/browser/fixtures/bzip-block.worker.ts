/// <reference lib="webworker" />

import { serveBzipBlockWorker } from "#src/codec/bzip/mod.ts";

serveBzipBlockWorker(globalThis);
