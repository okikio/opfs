/** Rust S3 metadata admission for bounded reads and known-size uploads. @module */
import { raceAbort } from "../../cancellation.ts";
import { close } from "../../close.ts";
import type { S3Client } from "./client.ts";
export {
  planS3Multipart,
  type S3MultipartKernel,
  type S3MultipartOptionsType,
  type S3MultipartPlanType,
} from "./plan.ts";

/** A loaded Rust adapter. The client retains authority over endpoint, signing and retries. */
export interface S3RangeKernel {
  /** Returns the admitted byte count or a negative protocol error. */
  checkS3(frame: Uint8Array): number;
}

/** An owned response snapshot. An empty local read has no remote revision evidence. */
export interface S3RangeResultType {
  /** Complete selected bytes. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** Strong ETag used for the read, or null for a local empty result. */
  readonly etag: string | null;
}

/** A refusal with the corresponding wire error and optional HTTP status. */
export class S3RangeError extends Error {
  /** Stable negative reason from metadata admission or body verification. */
  readonly code: number;
  /** HTTP status when the refusal occurred after dispatch. */
  readonly status?: number;

  /** Retains the reason and the HTTP response status when available. */
  constructor(code: number, status?: number) {
    super(`S3 range refused (${code}${status === undefined ? "" : `, HTTP ${status}`}).`);
    this.name = "S3RangeError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

/** Encodes headers only. Remote body bytes stay out of foreign memory. */
function frame(at: number, length: number, head: number, get: number, fields: readonly string[]): Uint8Array {
  const encoder = new TextEncoder();
  let size = 18 + fields.length * 2;
  const parts = fields.map((value) => {
    if (value.length > 2048) throw new S3RangeError(-23);
    const bytes = encoder.encode(value);
    size += bytes.length;
    if (size > 2048) throw new S3RangeError(-23);
    return bytes;
  });
  const bytes = new Uint8Array(size);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, 1);
  view.setUint8(1, get === 0 ? 0 : 1);
  view.setUint16(2, head, true);
  view.setUint16(4, get, true);
  view.setBigUint64(6, BigInt(at), true);
  view.setUint32(14, length, true);
  let offset = 18;
  for (const part of parts) {
    view.setUint16(offset, part.length, true);
    bytes.set(part, offset + 2);
    offset += part.length + 2;
  }
  return bytes;
}

function optional(value: string | null): string {
  return value === null ? "" : "1" + value;
}

function admitted(kernel: S3RangeKernel, bytes: Uint8Array, limit: number, status?: number): number {
  const count = kernel.checkS3(bytes);
  if (count < 0) throw new S3RangeError(count, status);
  if (!Number.isInteger(count) || count > limit) throw new S3RangeError(-28, status);
  return count;
}

/**
 * Reads a revision-bound range as owned bytes. Caps one read at 16 MiB.
 *
 * The HEAD and conditional GET use the caller's S3 client. The Rust adapter
 * admits both receipts before the host allocates the result. Errors and abort
 * retire the response, and an exact byte count is required at EOF.
 */
export async function readS3Range(
  client: Pick<S3Client, "request">,
  kernel: S3RangeKernel,
  key: string,
  at: number,
  length: number,
  signal?: AbortSignal,
): Promise<S3RangeResultType> {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(at) || at < 0 || !Number.isSafeInteger(length) || length < 0) {
    throw new S3RangeError(-22);
  }
  if (length > 16 * 1024 * 1024) throw new S3RangeError(-23);
  if (key.length === 0 || key.length > 1024 || new TextEncoder().encode(key).length > 1024) {
    throw new S3RangeError(-21);
  }
  if (length > 0 && length - 1 > Number.MAX_SAFE_INTEGER - at) throw new S3RangeError(-22);
  if (length === 0) {
    admitted(kernel, frame(at, 0, 0, 0, [key]), 0);
    return { bytes: new Uint8Array(), etag: null };
  }

  const cancellation = signal === undefined ? {} : { signal };
  const head = await client.request({ method: "HEAD", key, ...cancellation });
  const etag = head.headers.get("etag") ?? "";
  const fields = [key, head.headers.get("content-length") ?? "", etag];
  let expected: number;
  try {
    expected = admitted(kernel, frame(at, length, head.status, 0, fields), length, head.status);
    if (expected === 0) throw new S3RangeError(-28, head.status);
  } catch (reason) {
    await close(head.body ? [() => head.body!.cancel(reason)] : [], [reason]);
    throw reason;
  }
  await head.body?.cancel();
  signal?.throwIfAborted();

  const response = await client.request({
    method: "GET",
    key,
    headers: { range: `bytes=${at}-${at + expected - 1}`, "if-match": etag },
    ...cancellation,
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const size = admitted(
      kernel,
      frame(at, length, head.status, response.status, [
        ...fields,
        response.headers.get("content-range") ?? "",
        optional(response.headers.get("content-length")),
        optional(response.headers.get("content-encoding")),
        response.headers.get("etag") ?? "",
      ]),
      expected,
      response.status,
    );
    if (size !== expected || response.body === null) throw new S3RangeError(-28, response.status);
    reader = response.body.getReader();
    const bytes = new Uint8Array(size);
    let offset = 0;
    while (true) {
      signal?.throwIfAborted();
      const chunk = await (signal ? raceAbort(reader.read(), signal) : reader.read());
      signal?.throwIfAborted();
      if (chunk.done) break;
      if (chunk.value.length === 0 || chunk.value.length > size - offset) throw new S3RangeError(-29, response.status);
      bytes.set(chunk.value, offset);
      offset += chunk.value.length;
    }
    if (offset !== size) throw new S3RangeError(-30, response.status);
    return { bytes, etag };
  } catch (reason) {
    const body = reader ?? response.body;
    await close(body === null ? [] : [() => body.cancel(reason)], [reason]);
    throw reason;
  } finally {
    reader?.releaseLock();
  }
}
