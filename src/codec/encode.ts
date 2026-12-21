/** Bounded stored-block encoder for hosts without a DEFLATE compression stream. @module */
import { crc32 } from "../hash.ts";
import type { DeflateEncoder } from "../native/deflate.ts";
import { adler32 } from "./zlib.ts";

/** Use 16 KiB blocks so one input write can enqueue only a bounded amount of output. */
const blockBytes = 16384;
const headerBytes = 5;

/**
 * Write an RFC 1951 stream of byte-aligned stored blocks, optionally framed as zlib or gzip.
 * Block boundaries depend on the total input size, so producer chunking does not change the bytes.
 * The compressor owns its staging block until it enqueues that block and allocates another on demand.
 */
export function encodeDeflate(
  format: "gzip" | "deflate" | "deflate-raw",
): TransformStream<Uint8Array, Uint8Array<ArrayBuffer>> {
  let block: Uint8Array<ArrayBuffer> | undefined;
  let length = 0;
  let size = 0;
  let checksum = format === "gzip" ? 0xffffffff : 1;

  function emit(output: TransformStreamDefaultController<Uint8Array<ArrayBuffer>>, final: boolean): void {
    const bytes = block ?? new Uint8Array(headerBytes);
    const data = new DataView(bytes.buffer);
    bytes[0] = final ? 1 : 0;
    data.setUint16(1, length, true);
    data.setUint16(3, length ^ 0xffff, true);
    const payload = bytes.subarray(headerBytes, headerBytes + length);
    if (format === "gzip") {
      checksum = crc32(payload, checksum);
      size = (size + length) >>> 0;
    } else if (format === "deflate") {
      checksum = adler32(payload, checksum);
    }
    output.enqueue(bytes.subarray(0, headerBytes + length));
    block = undefined;
    length = 0;
  }

  return new TransformStream<Uint8Array, Uint8Array<ArrayBuffer>>({
    start(output) {
      // Fixed headers advertise DEFLATE without a dictionary or optional file metadata.
      if (format === "gzip") output.enqueue(new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]));
      else if (format === "deflate") output.enqueue(new Uint8Array([0x78, 0x01]));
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
      if (format === "deflate-raw") return;
      const footer = new Uint8Array(format === "gzip" ? 8 : 4);
      const data = new DataView(footer.buffer);
      if (format === "gzip") {
        data.setUint32(0, checksum ^ 0xffffffff, true);
        data.setUint32(4, size, true);
      } else {
        data.setUint32(0, checksum);
      }
      output.enqueue(footer);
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
