/** Bounded DEFLATE decoder for hosts without native decompression. @module */
import { isBytes, toView } from "../bytes.ts";
import { close } from "../close.ts";
import { assertAtMost, assertInteger, createFormatLedger, resolveLimits } from "../format/budget.ts";
import type { FormatWorkType } from "../format/budget.ts";
import { FormatError, invalid } from "../format/error.ts";
import { crc32 } from "../hash.ts";
import { type DeflateDecoder, type DeflateFormat, type DeflateLimits, maxDeflateBlocks } from "../native/deflate.ts";
import { DeflateBits, Inflate } from "./deflate.ts";
import type { CompressionOptionsType } from "./native.ts";
import { adler32, prepareZlibDictionary, type ZlibDictionaryType, zlibWindow } from "./zlib.ts";

/** A remote sequential decoder uses the same progress receipts as the local Wasm binding. */
interface RemoteDecoderType {
  step(input: Uint8Array, capacity: number, final: boolean): Promise<ReturnType<DeflateDecoder["step"]>>;
  close(reason?: unknown): Promise<void>;
}

/** Bind a remote decoder after the stream has resolved framing and budgets. */
export type OpenRemoteDeflateType = (profile: {
  readonly format: DeflateFormat;
  readonly concatenated: boolean;
  readonly dictionary?: ZlibDictionaryType;
  readonly limits: DeflateLimits;
  readonly inputCapacity: number;
  readonly outputCapacity: number;
}) => RemoteDecoderType;

/**
 * Decode with one admitted producer chunk, a 32 KiB history, and one bounded destination.
 * EOF certifies DEFLATE termination and the trailer for framed formats. Earlier chunks are only a decoded prefix.
 */
export function decompressDeflate(
  source: ReadableStream<Uint8Array> | (() => ReadableStream<Uint8Array>),
  format: DeflateFormat,
  options: CompressionOptionsType,
  remote?: OpenRemoteDeflateType,
): ReadableStream<Uint8Array> {
  return decode(source, format, options, undefined, remote);
}

/** Decode the first gzip member and report its exact compressed size after validating its trailer.
 *
 * The producer may have delivered a chunk that extends past the member. A caller with an addressable
 * source can reuse that chunk for the next member. Normal codec streams still require exact input EOF.
 */
export function decompressGzipMember(
  source: ReadableStream<Uint8Array>,
  options: CompressionOptionsType,
  memberEnd: (bytes: number) => void,
): ReadableStream<Uint8Array> {
  return decode(source, "gzip", options, memberEnd);
}

function decode(
  source: ReadableStream<Uint8Array> | (() => ReadableStream<Uint8Array>),
  format: "gzip" | "deflate" | "deflate-raw",
  options: CompressionOptionsType,
  memberEnd?: (bytes: number) => void,
  remote?: OpenRemoteDeflateType,
): ReadableStream<Uint8Array> {
  const limits = resolveLimits(options);
  const ledger = createFormatLedger(limits);
  const sharedLedger = options.ledger;
  let remaining = Math.min(limits.maxDecodedBytes, limits.maxOutputBytes);
  const signal = options.signal;
  const maximum = options.maxChunkBytes ?? 65536;
  const inputBytes = options.inputChunkBytes ?? 1024;
  const codecMaximum = options.maxCodecChunkBytes ?? 4 * 1024 * 1024;
  const outputBytes = options.outputChunkBytes ?? 65536;
  const { maxBlocks } = options;
  if (maxBlocks !== undefined) {
    assertInteger(maxBlocks, "DEFLATE maxBlocks");
    if (maxBlocks > maxDeflateBlocks) throw new RangeError("DEFLATE maxBlocks cannot exceed 1048576.");
  }
  for (const [name, value] of Object.entries({ maximum, inputBytes, codecMaximum, outputBytes })) {
    assertInteger(value, name);
    if (value === 0) throw new RangeError(`${name} must be positive.`);
  }
  if (inputBytes > 65536) throw new RangeError("Codec inputChunkBytes cannot exceed 64 KiB.");
  signal?.throwIfAborted();

  // Exact-member callers use the compressed extent to address indexed archives.
  const concatenated = !memberEnd && format === "gzip" && options.concatenatedGzip;
  const native = options.native;
  const foreignLimits = limits.maxSourceBytes <= 0xffffffff && remaining <= 0xffffffff;
  let dictionary = format === "deflate" && options.zlibDictionary !== undefined
    ? prepareZlibDictionary(options.zlibDictionary)
    : undefined;
  type DecoderType = DeflateDecoder | RemoteDecoderType;
  let build: ((limits: DeflateLimits) => DecoderType) | undefined;
  if (remote) {
    if (!foreignLimits) throw new RangeError("Shared DEFLATE byte limits cannot exceed unsigned 32-bit counts.");
    build = (limits) =>
      remote({
        format,
        concatenated: concatenated === true,
        ...(dictionary ? { dictionary } : {}),
        limits,
        inputCapacity: inputBytes,
        outputCapacity: capacity(),
      });
  } else if (!memberEnd) {
    if (dictionary) {
      if (foreignLimits) build = native?.createZlibDictionaryDecoder?.bind(native, dictionary);
    } else if (concatenated) {
      if (foreignLimits) build = native?.createGzipMembersDecoder?.bind(native);
    } else build = native?.createDeflateDecoder?.bind(native, format);
  }
  const empty = new Uint8Array();
  let foreign: DecoderType | undefined;
  let needsInput = true;
  const bits = new DeflateBits(empty);
  let input: Uint8Array = empty;
  let offset = 0;
  let supplied = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let ended = false;
  let sourceFailed = false;
  let cancelled = false;
  let inflate: Inflate | undefined;
  let ring: Uint8Array | undefined;
  let checksum = format === "gzip" ? 0xffffffff : 1;
  let size = 0;
  let blocks = 0;
  // A new gzip member resets history and checksums, while the stream keeps one work budget.
  const admitBlock = maxBlocks === undefined
    ? undefined
    : () => assertAtMost(++blocks, maxBlocks, "DEFLATE block count");
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let retirement: Promise<void> | undefined;
  const reserve = (kind: keyof FormatWorkType, count: number): void => {
    ledger.reserve(kind, count);
    sharedLedger?.reserve(kind, count);
  };

  /** Share producer retirement across abort, output cancellation, and failed parsing. */
  const retire = (reason?: unknown): Promise<void> =>
    retirement ??= (async () => {
      signal?.removeEventListener("abort", abort);
      input = empty;
      bits.bytes = empty;
      inflate = undefined;
      ring = undefined;
      dictionary = undefined;
      build = undefined;
      const decoder = foreign;
      foreign = undefined;
      await close([
        () => decoder && (Symbol.dispose in decoder ? decoder[Symbol.dispose]() : decoder.close(reason)),
        async () => {
          try {
            if (!ended && !sourceFailed) await reader?.cancel(reason);
          } finally {
            reader?.releaseLock();
            reader = undefined;
          }
        },
      ]);
    })();

  const fail = async (reason: unknown): Promise<void> => {
    try {
      await close([() => retire(reason)], [reason]);
    } catch (error) {
      if (!cancelled) controller.error(error);
    }
  };

  function abort(): void {
    void fail(signal?.reason);
  }

  /** Read lazily and charge each producer chunk once, independently of decoder input spans. */
  async function acquire(): Promise<boolean> {
    while (offset >= input.length) {
      if (ended || retirement) return false;
      signal?.throwIfAborted();
      reserve("requests", 1);
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader!.read();
      } catch (error) {
        sourceFailed = true;
        throw error;
      }
      signal?.throwIfAborted();
      if (retirement) return false;
      if (next.done) {
        ended = true;
        return false;
      }
      if (!isBytes(next.value)) throw new TypeError("Compression source must yield native bytes.");
      input = toView(next.value);
      offset = 0;
      reserve("sourceBytes", input.length);
      if (input.length > maximum) {
        throw new FormatError("budget-exceeded", "Compression producer chunk limit exceeded.");
      }
    }
    return true;
  }

  async function refill(): Promise<boolean> {
    if (!await acquire()) return false;
    const end = Math.min(offset + inputBytes, input.length);
    bits.supply(input.subarray(offset, end));
    supplied += end - offset;
    offset = end;
    return true;
  }

  /** Framing reads only aligned bytes and preserves bytes that belong to the next field. */
  async function byte(): Promise<number> {
    if (bits.position === bits.bytes.length * 8 && !await refill()) throw invalid("Compressed framing is truncated.");
    return bits.read(8);
  }

  /** Read a zlib identifier or footer without losing a split framing byte. */
  async function word(): Promise<number> {
    let value = 0;
    for (let at = 0; at < 4; at++) value = value * 256 + await byte();
    return value;
  }

  /** Parse optional fields incrementally, retaining only a small checksum batch. */
  async function gzipHeader(): Promise<void> {
    const batch = new Uint8Array(256);
    let used = 0;
    let headerChecksum = 0xffffffff;
    const read = async (): Promise<number> => {
      const value = await byte();
      batch[used++] = value;
      if (used === batch.length) {
        headerChecksum = crc32(batch, headerChecksum);
        used = 0;
      }
      return value;
    };
    if (await read() !== 31 || await read() !== 139 || await read() !== 8) throw invalid("Gzip header is invalid.");
    const flags = await read();
    if (flags & 224) throw invalid("Gzip header has reserved flags.");
    for (let i = 0; i < 6; i++) await read();
    if (flags & 4) {
      const length = await read() | (await read() << 8);
      for (let i = 0; i < length; i++) await read();
    }
    for (const flag of [8, 16]) {
      if (flags & flag) {
        while (await read() !== 0) {
          // Discard terminated filename and comment fields.
        }
      }
    }
    if (flags & 2) {
      const computed = (crc32(batch.subarray(0, used), headerChecksum) ^ 0xffffffff) & 65535;
      const expected = await byte() | (await byte() << 8);
      if (computed !== expected) throw new FormatError("checksum-mismatch", "Gzip header checksum does not match.");
    }
  }

  /** Validate one trailer. Report whether the next byte belongs to another admitted member. */
  async function nextMember(): Promise<boolean> {
    if (format === "gzip") {
      const trailer = new Uint8Array(8);
      for (let i = 0; i < trailer.length; i++) trailer[i] = await byte();
      const view = new DataView(trailer.buffer);
      if (view.getUint32(0, true) !== ((checksum ^ 0xffffffff) >>> 0) || view.getUint32(4, true) !== size) {
        throw new FormatError("checksum-mismatch", "Gzip trailer checksum or decoded size failed.");
      }
    } else if (format === "deflate") {
      if (await word() !== checksum) {
        throw new FormatError("checksum-mismatch", "Zlib Adler32 differs from decoded content.");
      }
    }
    if (memberEnd || (bits.position === bits.bytes.length * 8 && !await refill())) return false;
    if (concatenated) return true;
    throw invalid("Data follows the compressed stream.");
  }

  const capacity = () => Math.min(Math.max(1, remaining), outputBytes, codecMaximum, 65536);
  const publish = (chunk: Uint8Array): void => {
    reserve("decodedBytes", chunk.length);
    reserve("outputBytes", chunk.length);
    remaining -= chunk.length;
    controller.enqueue(chunk);
  };

  /** A kernel can still emit bytes after consuming its input. Drain it before awaiting the next producer read. */
  async function pullForeign(decoder: DecoderType): Promise<void> {
    while (!retirement) {
      if (needsInput && !ended) await acquire();
      if (retirement) return;
      const end = Math.min(offset + inputBytes, input.length);
      const pending = decoder.step(input.subarray(offset, end), capacity(), ended);
      const result = pending instanceof Promise ? await pending : pending;
      if (retirement) return;
      offset += result.read;
      needsInput = result.status === "input";
      if (needsInput && ended) throw invalid("DEFLATE stream ended before completion.");
      if (result.status === "done") {
        if (!ended) throw invalid("DEFLATE decoder reported completion before source EOF.");
        try {
          await retire();
          if (cancelled) return;
          signal?.throwIfAborted();
          if (result.bytes.length) publish(result.bytes);
          controller.close();
        } catch (reason) {
          if (!cancelled) controller.error(reason);
        }
        return;
      }
      if (result.bytes.length) {
        publish(result.bytes);
        return;
      }
    }
  }

  return new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      signal?.addEventListener("abort", abort, { once: true });
    },
    async pull(value) {
      if (retirement) return;
      try {
        if (build) {
          foreign = build({
            maxSourceBytes: limits.maxSourceBytes,
            maxDecodedBytes: remaining,
            ...(maxBlocks !== undefined ? { maxBlocks } : {}),
          });
          dictionary = undefined;
          build = undefined;
          reader = (typeof source === "function" ? source() : source).getReader();
        }
        if (foreign) {
          await pullForeign(foreign);
          return;
        }
        reader ??= (typeof source === "function" ? source() : source).getReader();
        let output: Uint8Array<ArrayBuffer> | undefined;
        while (!retirement) {
          if (!inflate) {
            let window = 32768;
            if (format === "gzip") await gzipHeader();
            let preset: Uint8Array | undefined;
            if (format === "deflate") {
              const method = await byte();
              const flags = await byte();
              window = zlibWindow(method, flags, dictionary !== undefined);
              if (flags & 32) {
                const id = await word();
                if (retirement) return;
                if (id !== dictionary?.id) {
                  throw new FormatError("checksum-mismatch", "Zlib preset dictionary identifier does not match.");
                }
                preset = dictionary.history;
              }
              dictionary = undefined;
            }
            if (retirement) return;
            if (concatenated) ring ??= new Uint8Array(window);
            inflate = new Inflate(bits, { signal, window, preset, admitBlock, ...(ring ? { ring } : {}) });
          }
          if (!inflate.done) {
            // At the exact limit, allow a one-byte probe for surplus decoded data or a valid end marker.
            output ??= new Uint8Array(capacity());
            let at = inflate.fill(output);
            while (!inflate.done && at < output.length) {
              if (!await refill()) throw invalid("DEFLATE data is truncated.");
              if (retirement) return;
              at = inflate.fill(output, at);
            }
            if (at > 0) {
              const chunk = at === output.length ? output : output.slice(0, at);
              if (format === "gzip") {
                checksum = crc32(chunk, checksum);
                size = (size + at) >>> 0;
              } else if (format === "deflate") checksum = adler32(chunk, checksum);
              publish(chunk);
              return;
            }
          }
          if (!await nextMember()) break;
          // The source window and ledger span the whole stream. DEFLATE history and integrity restart per member.
          inflate = undefined;
          checksum = 0xffffffff;
          size = 0;
        }
        if (retirement) return;
        const consumed = supplied - bits.bytes.length + bits.position / 8;
        try {
          await retire();
          if (cancelled) return;
          signal?.throwIfAborted();
          memberEnd?.(consumed);
          value.close();
        } catch (reason) {
          if (!cancelled) value.error(reason);
        }
      } catch (error) {
        if (!retirement) await fail(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await retire(reason);
    },
  }, { highWaterMark: 0 });
}
