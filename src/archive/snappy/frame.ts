/** Frame order and work admission shared by all Snappy readers. @module */
import { snappyPreamble } from "../snappy-block.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { FormatBudget, type FormatLimitsType } from "../../format/budget.ts";
import { checksum32c } from "../../crc32c.ts";
import type { ByteSource } from "../../source.ts";

/** A framed chunk carries at most 64 KiB of decoded bytes. */
export const snappyChunkBytes = 65536;

/** The frame stores the masked CRC32C of the plaintext, for either chunk kind. */
export function maskedSnappyCrc(bytes: Uint8Array): number {
  const crc = checksum32c(bytes);
  return (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;
}

/** Finite read and output budgets for one framed stream. */
export interface SnappyFrameOptionsType extends FormatLimitsType {
  /** Cancellation for reads and iteration. The caller retains the source. */
  readonly signal?: AbortSignal;
}

interface SnappyChunkType {
  readonly kind: 0 | 1;
  /** Masked CRC32C followed by the encoded or stored bytes. */
  readonly body: Uint8Array;
  readonly size: number;
  /** Offset of the first raw tag or stored byte within the body. */
  readonly start: number;
}

/** Walk headers in order. Charge a chunk's plaintext extent before granting its body to a decoder. */
export async function* scanSnappy(
  source: ByteSource,
  options: SnappyFrameOptionsType,
  bodyMaximum = 0xff_ffff,
): AsyncGenerator<SnappyChunkType> {
  const { signal } = options;
  signal?.throwIfAborted();
  const { size, stability } = source;
  if (stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("Snappy requires a stable byte source.");
  }
  const budget = new FormatBudget({ size, stability, read: source.read.bind(source) }, options, signal);
  let at = 0, identified = false;
  while (at < size) {
    const header = await budget.read(at, 4);
    const kind = header[0]!, length = header[1]! + header[2]! * 256 + header[3]! * 65536;
    at += 4;
    if (length > size - at) throw invalid("Truncated Snappy frame.");
    if (!identified && kind !== 255) throw invalid("Snappy stream identifier must come first.");
    if (kind === 255) {
      if (length !== 6) throw invalid("Invalid Snappy identifier length.");
      const signature = await budget.read(at, length);
      if (String.fromCharCode(...signature) !== "sNaPpY") throw invalid("Invalid Snappy identifier.");
      identified = true;
    } else if (kind === 0 || kind === 1) {
      if (length < 4 || length > (kind === 0 ? bodyMaximum : snappyChunkBytes + 4)) {
        throw invalid("Invalid Snappy chunk size.");
      }
      const body = await budget.read(at, length);
      const preamble = kind === 0 ? snappyPreamble(body.subarray(4), snappyChunkBytes) : { size: length - 4, end: 0 };
      budget.decoded(preamble.size);
      budget.output(preamble.size);
      yield { kind, body, size: preamble.size, start: 4 + preamble.end };
    } else if (kind < 128) {
      throw unsupported("Unrecognized mandatory Snappy chunk.");
    }
    at += length;
  }
  if (!identified) throw invalid("Missing Snappy stream identifier.");
}
