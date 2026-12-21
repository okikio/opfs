/** Read sequential gzip members with one bounded compressed lookahead span. @module */
import { decompressGzipMember } from "../../codec/inflate.ts";
import { close } from "../../close.ts";
import type { FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid } from "../../format/error.ts";

import type { InflateType } from "./gzip.ts";

const CHUNK = 65536;

/** Create one serial reader for one operation. Its cache borrows the already admitted initial bytes. */
export function createMemberReader(budget: FormatBudget, signal?: AbortSignal, initial: Uint8Array = new Uint8Array()) {
  let head = 0;
  let window: Uint8Array = initial;

  /** Decode a member starting at start, within limit, and retain only the selected interval. */
  return async function readMember(
    start: number,
    limit: number,
    options: { readonly from?: number; readonly take?: number; readonly onChunk?: (chunk: Uint8Array) => void },
  ): Promise<{ readonly end: number; readonly member: InflateType } | undefined> {
    signal?.throwIfAborted();
    let at = start;
    let end = start;
    let sourceFailed = false;
    const source = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (at === limit) return controller.close();
        try {
          if (at < head || at - head >= window.length) {
            window = await budget.read(at, Math.min(CHUNK, limit - at));
            head = at;
          }
          const length = Math.min(window.length - (at - head), limit - at);
          const bytes = window.subarray(at - head, at - head + length);
          at += length;
          controller.enqueue(bytes);
        } catch (reason) {
          sourceFailed = true;
          controller.error(reason);
        }
      },
    }, { highWaterMark: 0 });

    const { from = 0, take = 0, onChunk } = options;
    const bytes = new Uint8Array(take);
    const tail = new Uint8Array(4);
    let size = 0;
    let filled = 0;
    const decodedLimit = budget.limits.maxDecodedBytes - budget.inspect().decodedBytes;
    const reader = decompressGzipMember(source, {
      ...(signal === undefined ? {} : { signal }),
      maxSourceBytes: limit - start,
      maxRequests: Math.ceil((limit - start) / CHUNK) + 2,
      maxDecodedBytes: decodedLimit,
      maxOutputBytes: decodedLimit,
    }, (length) => {
      end = start + length;
    }).getReader();
    let terminal = false;
    let failure: readonly unknown[] = [];
    try {
      while (true) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (reason) {
          terminal = true;
          if (
            !signal?.aborted && !sourceFailed && reason instanceof FormatError &&
            (reason.code === "invalid-archive" || reason.code === "checksum-mismatch")
          ) return undefined;
          throw reason;
        }
        if (next.done) {
          terminal = true;
          break;
        }
        const chunk = next.value;
        budget.decoded(chunk.length);
        const low = Math.max(from, size);
        const high = Math.min(from + take, size + chunk.length);
        if (high > low) {
          bytes.set(chunk.subarray(low - size, high - size), low - from);
          filled = high - from;
        }
        onChunk?.(chunk);
        if (chunk.length >= tail.length) tail.set(chunk.subarray(chunk.length - tail.length));
        else {
          tail.copyWithin(0, chunk.length);
          tail.set(chunk, tail.length - chunk.length);
        }
        size += chunk.length;
      }
    } catch (reason) {
      failure = [reason];
    } finally {
      await close([() => terminal ? undefined : reader.cancel(failure[0]), () => reader.releaseLock()], failure);
    }
    if (end <= start) throw invalid("Gzip member consumed no compressed input.");
    return { end, member: { bytes: bytes.subarray(0, filled), size, tail } };
  };
}
