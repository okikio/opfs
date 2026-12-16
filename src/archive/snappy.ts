/** Checked Snappy framing over borrowed, exact-range bytes. @module */
import { checksum32c } from "../crc32c.ts";
import type { ByteSourceType } from "../source.ts";
import { ArchiveBudget, type ArchiveLimitsType } from "./budget.ts";
import { invalid, unsupported } from "./error.ts";
import { createView } from "./field.ts";

export { ArchiveError } from "./error.ts";
export type { ArchiveErrorCodeType } from "./error.ts";
export type { ArchiveLedgerType, ArchiveLimitsType, ArchiveWorkType } from "./budget.ts";
export type { ByteSourceType, SourceReadOptionsType } from "../source.ts";

export interface SnappyOptionsType extends ArchiveLimitsType {
  /** Cancellation for reads and iteration. The caller retains the source. */
  readonly signal?: AbortSignal;
}

/** Decode a complete stream block after admitting its declared size. */
function unpack(input: Uint8Array, budget: ArchiveBudget): Uint8Array {
  let at = 0;
  const read = (width: number): number => {
    if (width > input.length - at) throw invalid("Truncated Snappy element.");
    let value = 0;
    for (let i = 0; i < width; i++) value += input[at++]! * 256 ** i;
    return value;
  };
  let size = 0;
  for (let i = 0;; i++) {
    if (i === 5) throw invalid("Snappy size preamble exceeds five bytes.");
    const byte = read(1);
    size += (byte & 127) * 128 ** i;
    if (size > 65536) throw invalid("Snappy block exceeds 64 KiB decoded.");
    if (byte < 128) break;
  }
  budget.decoded(size);
  budget.output(size);
  const output = new Uint8Array(size);
  let written = 0;
  while (at < input.length) {
    const tag = read(1), kind = tag & 3, upper = tag >>> 2;
    if (kind === 0) {
      const length = (upper < 60 ? upper : read(upper - 59)) + 1;
      if (length > input.length - at || length > size - written) throw invalid("Invalid Snappy literal extent.");
      output.set(input.subarray(at, at + length), written);
      at += length;
      written += length;
      continue;
    }
    const length = kind === 1 ? ((tag >>> 2) & 7) + 4 : upper + 1;
    const distance = kind === 1 ? (tag & 224) * 8 + read(1) : read(kind === 2 ? 2 : 4);
    if (distance === 0 || distance > written || length > size - written) throw invalid("Invalid Snappy backreference.");
    // Copy forward because repeated patterns can overlap the destination.
    for (let i = 0; i < length; i++, written++) output[written] = output[written - distance]!;
  }
  if (written !== size) throw invalid("Snappy block ended before its declared size.");
  return output;
}

/**
 * Yield owned blocks only after each block's masked CRC32C matches.
 * Ending iteration early leaves the remaining stream unchecked. The format has no
 * terminal checksum, so clean chunk-boundary truncation cannot be detected.
 */
export async function* readSnappy(source: ByteSourceType, options: SnappyOptionsType = {}): AsyncGenerator<Uint8Array> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (source.stability !== "immutable" && source.stability !== "provider" && source.stability !== "caller") {
    throw new TypeError("Snappy requires a stable byte source.");
  }
  const budget = new ArchiveBudget(source, options, signal), size = source.size;
  let at = 0, identified = false;
  while (at < size) {
    const header = await budget.read(at, 4);
    const type = header[0]!, length = header[1]! + header[2]! * 256 + header[3]! * 65536;
    at += 4;
    if (length > size - at) throw invalid("Truncated Snappy frame.");
    if (!identified && type !== 255) throw invalid("Snappy stream identifier must come first.");
    if (type === 255) {
      if (length !== 6) throw invalid("Invalid Snappy identifier length.");
      const signature = await budget.read(at, length);
      if (String.fromCharCode(...signature) !== "sNaPpY") throw invalid("Invalid Snappy identifier.");
      identified = true;
    } else if (type === 0 || type === 1) {
      if (length < 4 || (type === 1 && length > 65540)) throw invalid("Invalid Snappy chunk size.");
      const chunk = await budget.read(at, length);
      const expected = createView(chunk).getUint32(0, true);
      const payload = chunk.subarray(4);
      let bytes: Uint8Array;
      if (type === 0) {
        bytes = unpack(payload, budget);
      } else {
        budget.decoded(payload.length);
        budget.output(payload.length);
        bytes = new Uint8Array(payload);
      }
      const crc = checksum32c(bytes);
      if ((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0 !== expected) {
        throw invalid("Snappy chunk CRC32C mismatch.");
      }
      signal?.throwIfAborted();
      yield bytes;
    } else if (type < 128) {
      throw unsupported("Unrecognized mandatory Snappy chunk.");
    }
    at += length;
  }
  if (!identified) throw invalid("Missing Snappy stream identifier.");
}
