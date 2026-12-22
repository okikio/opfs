/** Write independent packets for the portable Snappy framing format. @module */
import { FormatBudget } from "../../format/budget.ts";
import { createView } from "../../format/field.ts";
import type { Native } from "../../native/types.ts";
import type { ByteSource } from "../../source.ts";
import { SnappyMatchTable } from "./encode.ts";
import { maskedSnappyCrc, snappyChunkBytes, type SnappyFrameOptionsType } from "./frame.ts";

export type { SnappyFrameOptionsType } from "./frame.ts";

/** Limits apply to plaintext reads and the emitted wire, including framing bytes. */
export interface SnappyWriteOptionsType extends SnappyFrameOptionsType {
  /** Use `stored` to skip match search. The default chooses compression when it saves bytes. */
  readonly strategy?: "fast" | "stored";
  /** When present, the native packet writer receives one borrowed plaintext chunk per call. */
  readonly native?: Pick<Native, "writeSnappyChunk">;
}

export type SnappyStrategyType = NonNullable<SnappyWriteOptionsType["strategy"]>;

/** One owner admits source, decoded work and emitted bytes for either writer. */
export function openSnappyWrite(source: ByteSource, options: SnappyWriteOptionsType) {
  const { signal, strategy = "fast" } = options;
  signal?.throwIfAborted();
  if (strategy !== "fast" && strategy !== "stored") throw new TypeError("Invalid Snappy write strategy.");
  const { size, stability } = source;
  if (stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("Snappy requires a stable byte source.");
  }
  const budget = new FormatBudget({ size, stability, read: source.read.bind(source) }, options, signal);
  return { size, strategy, budget };
}

/** A fresh identifier packet belongs to the caller after emission. */
export function snappyIdentifier(): Uint8Array<ArrayBuffer> {
  return Uint8Array.of(255, 6, 0, 0, 115, 78, 97, 80, 112, 89);
}

/** Reuse the match table and compression scratch without lending either to a caller. */
export function createSnappyPacketWriter(maximum: number, strategy: SnappyStrategyType) {
  const matches = strategy === "fast" && maximum >= 8 ? new SnappyMatchTable() : undefined;
  const scratch = matches ? new Uint8Array(maximum) : undefined;
  return (input: Uint8Array, admit: (bytes: number) => void): Uint8Array<ArrayBuffer> => {
    const packed = matches && scratch ? matches.encode(input, scratch) : 0;
    const payload = packed && scratch ? scratch.subarray(0, packed) : input;
    const bodyBytes = 4 + payload.length;
    admit(bodyBytes + 4);
    const packet = new Uint8Array(bodyBytes + 4);
    const header = createView(packet);
    header.setUint32(0, (bodyBytes << 8) | (packed ? 0 : 1), true);
    header.setUint32(4, maskedSnappyCrc(input), true);
    packet.set(payload, 8);
    return packet;
  };
}

/**
 * Yield one Snappy identifier and owned data packets in input order. Each read
 * borrows at most 64 KiB from a stable source. The caller retains the source and
 * may stop reading it by closing the iterator. A failure can leave a partial
 * frame in the destination. Publish the complete file only after normal completion.
 */
export async function* writeSnappy(
  source: ByteSource,
  options: SnappyWriteOptionsType = {},
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const { native, signal } = options;
  const encode = native?.writeSnappyChunk?.bind(native);
  const { size, strategy, budget } = openSnappyWrite(source, options);
  budget.output(10);
  yield snappyIdentifier();

  const admit = (length: number) => budget.output(length);
  const portable = encode ? undefined : createSnappyPacketWriter(Math.min(size, snappyChunkBytes), strategy);
  for (let at = 0; at < size;) {
    const length = Math.min(snappyChunkBytes, size - at);
    signal?.throwIfAborted();
    budget.decoded(length);
    const input = await budget.read(at, length);
    at += length;
    if (encode) {
      const packet = encode(strategy, input);
      signal?.throwIfAborted();
      admit(packet.length);
      yield packet;
    } else {
      yield portable!(input, admit);
    }
  }
}
