/// <reference lib="webworker" />
import { serveSharedSnappyWriteWorker } from "../../../src/native/shared.ts";

serveSharedSnappyWriteWorker(globalThis);
