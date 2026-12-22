/** Checked Snappy framing over borrowed, exact-range bytes. @module */
import { snappyPreamble, unpackSnappy } from "./snappy-block.ts";
import { checksum32c } from "../crc32c.ts";
import type { ByteSource } from "../source.ts";
import { FormatBudget, type FormatLimitsType } from "../format/budget.ts";
import { invalid, unsupported } from "../format/error.ts";
import { createView } from "../format/field.ts";
import type { NativeOptionsType } from "../native/types.ts";

export { FormatError } from "../format/error.ts";
export type { FormatErrorCodeType } from "../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../format/budget.ts";
export type { ByteSource, SourceReadOptionsType } from "../source.ts";

/** Finite read and output budgets for one framed stream. */
export interface SnappyOptionsType extends FormatLimitsType, NativeOptionsType {
  /** Cancellation for reads and iteration. The caller retains the source. */
  readonly signal?: AbortSignal;
}

/**
 * Yield owned blocks only after each block's masked CRC32C matches.
 * Ending iteration early leaves the remaining stream unchecked. The format has no
 * terminal checksum, so clean chunk-boundary truncation cannot be detected.
 */
export async function* readSnappy(source: ByteSource, options: SnappyOptionsType = {}): AsyncGenerator<Uint8Array> {
  const { signal } = options;
  signal?.throwIfAborted();
  if (source.stability !== "immutable" && source.stability !== "provider" && source.stability !== "caller") {
    throw new TypeError("Snappy requires a stable byte source.");
  }
  const budget = new FormatBudget(source, options, signal), size = source.size;
  const decode = options.native?.readSnappyChunk?.bind(options.native);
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
      const payload = chunk.subarray(4);
      let bytes: Uint8Array;
      const admit = (size: number): void => {
        budget.decoded(size);
        budget.output(size);
      };
      if (decode) {
        const size = type === 0 ? snappyPreamble(payload, 65536).size : payload.length;
        admit(size);
        bytes = decode(type, chunk, size);
      } else {
        if (type === 0) {
          bytes = unpackSnappy(payload, 65536, admit);
        } else {
          admit(payload.length);
          bytes = new Uint8Array(payload);
        }
        const expected = createView(chunk).getUint32(0, true);
        const crc = checksum32c(bytes);
        if ((((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0 !== expected) {
          throw invalid("Snappy chunk CRC32C mismatch.");
        }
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
