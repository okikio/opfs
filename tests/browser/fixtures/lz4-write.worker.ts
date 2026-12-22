/// <reference lib="webworker" />

import { serveLz4EncodeWorker } from "#src/codec/lz4/mod.ts";

serveLz4EncodeWorker(globalThis);
