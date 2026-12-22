/// <reference lib="webworker" />

import { decodeLzip, type LzipDeliveryType } from "./lzip.ts";

export interface LzipWorkerRequestType extends LzipDeliveryType {
  /** A shared input stays immutable until the Worker replies. */
  readonly input: ArrayBuffer | SharedArrayBuffer;
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<LzipWorkerRequestType>) => {
  try {
    const bytes = await decodeLzip(new Uint8Array(data.input), data);
    globalThis.postMessage({ bytes }, [bytes.buffer]);
  } catch (reason) {
    globalThis.postMessage({ error: String(reason) });
  }
}, { once: true });
