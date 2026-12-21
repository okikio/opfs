/** Bounded DEFLATE encoding for hosts without a compression stream. @module */
import { crc32 } from "../hash.ts";
import type { DeflateEncoder, DeflateFormat } from "../native/deflate.ts";
import { blockBytes, FixedBlock } from "./match.ts";
import { adler32, type ZlibDictionaryType } from "./zlib.ts";

export const headerBytes = 6; // A stored block after a fixed block may need a second header byte for alignment.

/** Write the wrapper prefix, including the identifier when a zlib dictionary is supplied. */
export function deflateHeader(format: DeflateFormat, dictionaryId?: number): Uint8Array<ArrayBuffer> {
  if (format === "gzip") return new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  if (format === "deflate") {
    if (dictionaryId === undefined) return new Uint8Array([0x78, 0x01]);
    // 0x7820 sets FDICT, declares a 32 KiB window and already satisfies FCHECK.
    const prefix = Uint8Array.of(0x78, 0x20, 0, 0, 0, 0);
    new DataView(prefix.buffer).setUint32(2, dictionaryId);
    return prefix;
  }
  return new Uint8Array();
}

/** Complete the wrapper with the checksum and, for gzip, the input size modulo 2^32. */
export function deflateFooter(format: DeflateFormat, checksum: number, size: number): Uint8Array<ArrayBuffer> {
  const footer = new Uint8Array(format === "gzip" ? 8 : format === "deflate" ? 4 : 0);
  if (format === "gzip") {
    const data = new DataView(footer.buffer);
    data.setUint32(0, checksum ^ 0xffffffff, true);
    data.setUint32(4, size, true);
  } else if (format === "deflate") {
    new DataView(footer.buffer).setUint32(0, checksum);
  }
  return footer;
}

/** Write a stored header in a six-byte span and return its starting offset. */
export function storedHeader(bytes: Uint8Array, length: number, final: boolean, tail: number, width: number): number {
  const data = new DataView(bytes.buffer, bytes.byteOffset, headerBytes);
  const start = width > 5 ? 0 : 1;
  bytes[start] = tail | (Number(final) << width);
  if (start === 0) bytes[1] = 0;
  data.setUint16(2, length, true);
  data.setUint16(4, length ^ 0xffff, true);
  return start;
}

/** Open the host encoder if it accepts this format, or use the bounded TypeScript writer. */
export function openDeflateEncoder(
  format: "gzip" | "deflate" | "deflate-raw",
  portable?: "fixed" | "stored",
): ReadableWritablePair<Uint8Array, Uint8Array<ArrayBuffer>> {
  const Codec = globalThis.CompressionStream;
  if (portable === undefined && typeof Codec === "function") {
    try {
      return new Codec(format);
    } catch {
      // Some hosts implement the constructor but reject a particular wrapper.
    }
  }
  return encodeDeflate(format, portable);
}

/**
 * Write RFC 1951 stored or fixed Huffman blocks, optionally framed as zlib or gzip.
 * Block boundaries depend on the total input size, so producer chunking does not change the bytes.
 * The compressor owns its staging block until it enqueues that block and allocates another on demand.
 */
export function encodeDeflate(
  format: "gzip" | "deflate" | "deflate-raw",
  strategy: "fixed" | "stored" = "fixed",
  dictionary?: ZlibDictionaryType,
): TransformStream<Uint8Array, Uint8Array<ArrayBuffer>> {
  let block: Uint8Array<ArrayBuffer> | undefined;
  let fixed: FixedBlock | undefined;
  let width = 0;
  let tail = 0;
  let length = 0;
  let size = 0;
  const dictionaryId = dictionary?.history.length ? dictionary.id : undefined;
  let history = dictionary?.history;
  let checksum = format === "gzip" ? 0xffffffff : 1;

  function emit(output: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>, final: boolean): void {
    const bytes = block ?? new Uint8Array(headerBytes);
    const payload = bytes.subarray(headerBytes, headerBytes + length);
    if (format === "gzip") {
      checksum = crc32(payload, checksum);
      size = (size + length) >>> 0;
    } else if (format === "deflate") {
      checksum = adler32(payload, checksum);
    }
    // The first emitted block is full-sized unless it is the only block.
    let input: Uint8Array = payload;
    let start = 0;
    if (history?.length && payload.length) {
      start = history.length;
      input = new Uint8Array(start + payload.length);
      input.set(history);
      input.set(payload, start);
    }
    // Only the first logical block references preset history. Later blocks keep the existing local match policy.
    history = undefined;
    const packed = strategy === "fixed"
      ? (fixed ??= new FixedBlock(length)).write(input, final, tail, width, start)
      : undefined;
    if (packed) {
      if (packed.bytes.length) output.enqueue(packed.bytes);
      width = packed.width;
      tail = packed.tail;
    } else {
      const start = storedHeader(bytes, length, final, tail, width);
      output.enqueue(bytes.subarray(start, headerBytes + length));
      width = 0;
      tail = 0;
    }
    block = undefined;
    length = 0;
  }

  return new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
    start(output) {
      if (format !== "deflate-raw") output.enqueue(deflateHeader(format, dictionaryId));
    },
    transform(input, output) {
      let offset = 0;
      while (offset < input.length) {
        block ??= new Uint8Array(headerBytes + blockBytes);
        const count = Math.min(blockBytes - length, input.length - offset);
        block.set(input.subarray(offset, offset + count), headerBytes + length);
        length += count;
        offset += count;
        if (length === blockBytes) emit(output, false);
      }
    },
    flush(output) {
      // The last block can be empty. Its final flag belongs to EOF, not to a transport chunk.
      emit(output, true);
      if (format !== "deflate-raw") output.enqueue(deflateFooter(format, checksum, size));
    },
  });
}

/** Fill a bounded transform queue from one admitted producer span. The caller owns the encoder. */
export function encodeForeign(
  encoder: () => DeflateEncoder,
  capacity: number,
): TransformStream<Uint8Array<ArrayBuffer>, Uint8Array> {
  function write(
    input: Uint8Array,
    output: TransformStreamDefaultController<Uint8Array>,
    finalInput: boolean,
  ): void {
    const state = encoder();
    let offset = 0;
    while (true) {
      const step = state.step(input.subarray(offset), capacity, finalInput);
      offset += step.read;
      if (step.bytes.length) output.enqueue(step.bytes);
      if (step.status !== "output") {
        if (offset !== input.length || (step.status === "done") !== finalInput) {
          throw new TypeError("The DEFLATE writer ended an input span out of sequence.");
        }
        return;
      }
      if (step.bytes.length !== capacity) throw new TypeError("The DEFLATE writer did not fill its output span.");
    }
  }

  return new TransformStream({
    transform(input, output) {
      write(input, output, false);
    },
    flush(output) {
      write(new Uint8Array(), output, true);
    },
  });
}
