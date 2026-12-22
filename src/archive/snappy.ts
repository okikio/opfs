/** Checked Snappy framing over borrowed, exact-range bytes. @module */
import { decodeSnappyTags } from "./snappy-block.ts";
import type { ByteSource } from "../source.ts";
import { invalid } from "../format/error.ts";
import { createView } from "../format/field.ts";
import type { NativeOptionsType } from "../native/types.ts";
import { maskedSnappyCrc, scanSnappy, type SnappyFrameOptionsType } from "./snappy/frame.ts";

export type { SnappyFrameOptionsType } from "./snappy/frame.ts";

export { serveSnappyWriteWorker, type SnappyWriteWorkerOptionsType, writeSnappyWorkers } from "./snappy/worker.ts";
export { type SnappyWriteOptionsType, writeSnappy } from "./snappy/write.ts";
export { FormatError } from "../format/error.ts";
export type { FormatErrorCodeType } from "../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../format/budget.ts";
export type { ByteSource, SourceReadOptionsType } from "../source.ts";

/** Finite read and output budgets for one framed stream. */
export interface SnappyOptionsType extends SnappyFrameOptionsType, NativeOptionsType {}

/**
 * Yield owned blocks only after each block's masked CRC32C matches.
 * Ending iteration early leaves the remaining stream unchecked. The format has no
 * terminal checksum, so clean chunk-boundary truncation cannot be detected.
 */
export async function* readSnappy(source: ByteSource, options: SnappyOptionsType = {}): AsyncGenerator<Uint8Array> {
  const { native, signal } = options;
  const decode = native?.readSnappyChunk?.bind(native);
  for await (const { kind, body, size, start } of scanSnappy(source, options)) {
    if (decode) {
      const bytes = decode(kind, body, size);
      signal?.throwIfAborted();
      yield bytes;
      continue;
    }
    const payload = body.subarray(start);
    const bytes = kind === 0 ? decodeSnappyTags(payload, size) : new Uint8Array(payload);
    const expected = createView(body).getUint32(0, true);
    if (maskedSnappyCrc(bytes) !== expected) {
      throw invalid("Snappy chunk CRC32C mismatch.");
    }
    signal?.throwIfAborted();
    yield bytes;
  }
}

export type { WorkerMessageScope } from "../worker/request.ts";
export type { SnappyWorkerBackendType, SnappyWorkerKernelType } from "./snappy/worker.ts";
export type { SnappyWorkerOptionsType } from "./snappy/ordered.ts";
