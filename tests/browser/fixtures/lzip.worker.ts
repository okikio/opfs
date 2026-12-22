/// <reference lib="webworker" />

import { decodeLzip, encodeLzip, type LzipDeliveryType } from "./lzip.ts";

export interface LzipWorkerRequestType extends LzipDeliveryType {
  readonly operation: "read" | "write";
  /** A shared input stays immutable until the Worker replies. */
  readonly input: ArrayBuffer | SharedArrayBuffer;
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<LzipWorkerRequestType>) => {
  try {
    const operation = data.operation === "write" ? encodeLzip : decodeLzip;
    const bytes = await operation(new Uint8Array(data.input), data);
    globalThis.postMessage({ bytes }, [bytes.buffer]);
  } catch (reason) {
    globalThis.postMessage({ error: String(reason) });
  }
}, { once: true });
