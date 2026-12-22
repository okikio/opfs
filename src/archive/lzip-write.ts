/** Bounded, independent Lzip member writes over a stable byte source. @module */
import { raceAbort } from "../cancellation.ts";
import { encodeLzipPayload } from "../codec/lzma/encode.ts";
import { FormatBudget, type FormatLimitsType } from "../format/budget.ts";
import { FormatError } from "../format/error.ts";
import { crc32 } from "../hash.ts";
import { checkLzipWritten, lzipBufferedBytes, lzipMemberInputBytes, lzipMinimumBytes } from "../native/lzip.ts";
import type { NativeOptionsType } from "../native/types.ts";
import type { ByteSource } from "../source.ts";

const headerBytes = 6;
const trailerBytes = 20;
const defaultMemberBytes = 1 << 20;

/** Limits for writing complete, independently decodable Lzip members. */
export interface LzipWriteOptionsType extends FormatLimitsType, NativeOptionsType {
  /** Plaintext per member, from 1 byte to 8 MiB. Defaults to 1 MiB. */
  readonly memberBytes?: number;
  /** Stop before reading or publishing the next member. */
  readonly signal?: AbortSignal;
}

/** Admit a stable source and reuse the same member policy across writer backends. */
export function openLzipWrite(
  source: ByteSource,
  memberBytes = defaultMemberBytes,
  limits: FormatLimitsType = {},
  signal?: AbortSignal,
): { budget: FormatBudget; size: number; count: number; memberBytes: number } {
  signal?.throwIfAborted();
  if (!Number.isSafeInteger(memberBytes) || memberBytes < 1 || memberBytes > lzipMemberInputBytes) {
    throw new RangeError("Invalid Lzip member size.");
  }
  const { size, stability } = source;
  if (stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("Lzip requires a stable byte source.");
  }
  const budget = new FormatBudget({ size, stability, read: source.read.bind(source) }, limits, signal);
  const count = Math.max(1, Math.ceil(size / memberBytes));
  if (
    size > budget.limits.maxSourceBytes || size > budget.limits.maxDecodedBytes ||
    (size > 0 && count > budget.limits.maxRequests)
  ) {
    throw new FormatError("budget-exceeded", "Lzip source exceeds the write policy.");
  }
  return { budget, size, count, memberBytes };
}

/** Encode into a capped member buffer, keeping room for its CRC and size trailer. */
function packet(input: Uint8Array, limit: number, admit: (bytes: number) => void): Uint8Array<ArrayBuffer> {
  let bytes = new Uint8Array(Math.min(limit, Math.min(input.length + lzipMinimumBytes, 65536)));
  bytes.set([0x4c, 0x5a, 0x49, 0x50, 1, 16]); // LZIP, version 1, 64 KiB dictionary.
  let at = headerBytes;
  encodeLzipPayload(input, (byte) => {
    if (at + trailerBytes === bytes.length) {
      if (bytes.length === limit) throw new FormatError("budget-exceeded", "Lzip member exceeds the output limit.");
      const next = new Uint8Array(Math.min(limit, bytes.length * 2));
      next.set(bytes.subarray(0, at));
      bytes = next;
    }
    bytes[at++] = byte;
  });
  const extent = at + trailerBytes;
  admit(extent);
  const trailer = new DataView(bytes.buffer, at, trailerBytes);
  trailer.setUint32(0, crc32(input) ^ 0xffff_ffff, true);
  trailer.setBigUint64(4, BigInt(input.length), true);
  trailer.setBigUint64(12, BigInt(extent), true);
  return bytes.length === extent ? bytes : bytes.slice(0, extent);
}

/**
 * Yield owned version 1 members in source order. A zero-byte source yields one
 * empty member. The caller retains the source. Closing the iterator prevents
 * future reads. Publish a destination only after the iterator completes.
 * A supplied native writer encodes one member synchronously. Cancellation is
 * checked before and after that call. Backends without a writer use TypeScript.
 */
export async function* writeLzip(
  source: ByteSource,
  { memberBytes: requestedMemberBytes, native, signal, ...limits }: LzipWriteOptionsType = {},
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const { budget, size, count, memberBytes } = openLzipWrite(source, requestedMemberBytes, limits, signal);
  const admit = (bytes: number) => budget.output(bytes);
  const encode = native?.writeLzipMember?.bind(native);
  for (let index = 0; index < count; index++) {
    const offset = index * memberBytes;
    const length = Math.min(memberBytes, size - offset);
    signal?.throwIfAborted();
    const remaining = budget.limits.maxOutputBytes - budget.inspect().outputBytes;
    if (remaining < lzipMinimumBytes) throw new FormatError("budget-exceeded", "Lzip member exceeds the output limit.");
    budget.decoded(length);
    const read = budget.read(offset, length);
    const input = await (signal ? raceAbort(read, signal) : read);
    signal?.throwIfAborted();
    if (!encode) {
      yield packet(input, remaining, admit);
      continue;
    }
    const capacity = Math.min(remaining, lzipBufferedBytes);
    const bytes = encode(input, capacity);
    signal?.throwIfAborted();
    checkLzipWritten(bytes.length, capacity);
    admit(bytes.length);
    yield bytes;
  }
}
