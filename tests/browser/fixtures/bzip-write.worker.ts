/// <reference lib="webworker" />

import { serveBzipWriteWorker } from "#src/codec/bzip/mod.ts";

if (!new URL(globalThis.location.href).searchParams.has("silent")) serveBzipWriteWorker(globalThis);
