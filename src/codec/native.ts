import { isBytes, toRequestBytes, toView } from "../bytes.ts";
import { close } from "../close.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";
import { assertInteger, createFormatLedger, resolveLimits } from "../format/budget.ts";
import type { FormatLimitsType, FormatWorkType } from "../format/budget.ts";
import type { DeflateEncoder } from "../native/deflate.ts";
import type { NativeOptionsType } from "../native/types.ts";
import { crc32 } from "../hash.ts";
import { decompressDeflate } from "./inflate.ts";
import { encodeDeflate, encodeForeign, openDeflateEncoder } from "./encode.ts";
import { openParallelDeflate, type ParallelDeflateOptionsType } from "./parallel.ts";
import { adler32, prepareZlibDictionary, zlibWindow } from "./zlib.ts";

/** Compression profiles. Gzip, zlib and raw DEFLATE have portable TypeScript implementations. */
export type CompressionFormatType = "gzip" | "deflate" | "deflate-raw" | "brotli" | "zstd";

/** Finite admission at the producer, native codec and consumer boundaries. */
export interface CompressionOptionsType extends FormatLimitsType, NativeOptionsType {
  /** Stops the producer and native codec together. */
  readonly signal?: AbortSignal;
  /** Force the TypeScript writer for raw DEFLATE, zlib or gzip. The fixed mode can emit stored blocks. */
  readonly portableCompression?: "fixed" | "stored";
  /** Choose a DEFLATE strategy on the selected backend, with the same TypeScript strategy as fallback. */
  readonly compressionStrategy?: "fixed" | "stored";
  /** Prepare fixed DEFLATE batches incrementally in dedicated workers. Omitting the factory uses local TypeScript. */
  readonly parallelDeflate?: Omit<ParallelDeflateOptionsType, "signal" | "maxOutputBytes" | "zlibDictionary">;
  /** Decode and validate every member in a concatenated gzip stream. */
  readonly concatenatedGzip?: boolean;
  /** Cap DEFLATE blocks read, including empty blocks and all members in a gzip sequence. Maximum 1048576. */
  readonly maxBlocks?: number;
  /** Preset dictionary for zlib reads and fixed writes. Keep the bytes stable until the call captures their identifier and suffix. */
  readonly zlibDictionary?: Uint8Array;
  /** Maximum acquired producer chunk, before splitting it into codec input. Default 64 KiB. */
  readonly maxChunkBytes?: number;
  /** Maximum bytes submitted to the codec at once. Default 1024 or 64 KiB for parallel writes. Maximum 64 KiB. */
  readonly inputChunkBytes?: number;
  /** Maximum native output chunk accepted after native allocation. Default 4 MiB. */
  readonly maxCodecChunkBytes?: number;
  /** Maximum output view delivered by one pull. Default 64 KiB. */
  readonly outputChunkBytes?: number;
}

/**
 * Compress one source using the selected backend or the runtime's Web codec. The portable gzip, zlib and
 * raw DEFLATE fallback selects fixed matches or stored blocks. The stream acquires its
 * source on first pull and releases it on EOF, cancel or failure. Codec budgets bound admitted
 * input and output. A native codec can allocate before reporting a chunk.
 */
export function compressStream(
  source: ReadableStream<Uint8Array>,
  format: CompressionFormatType,
  options: CompressionOptionsType = {},
): ReadableStream<Uint8Array> {
  return codecStream(source, format, "compress", options);
}

/**
 * Decode one compression stream. Gzip/zlib checksums are checked only at successful EOF;
 * prefixes are unauthenticated and cancellation does not certify the footer or the remaining input.
 */
export function decompressStream(
  source: ReadableStream<Uint8Array>,
  format: CompressionFormatType,
  options: CompressionOptionsType = {},
): ReadableStream<Uint8Array> {
  return codecStream(source, format, "decompress", options);
}

/** A transform and its producer pipeline share one teardown, including concurrent abort and output cancellation. */
export function codecStream(
  source: ReadableStream<Uint8Array> | (() => ReadableStream<Uint8Array>),
  format: CompressionFormatType,
  mode: "compress" | "decompress",
  options: CompressionOptionsType,
): ReadableStream<Uint8Array> {
  if (
    mode === "decompress" &&
    (options.maxBlocks !== undefined || options.native?.createDeflateDecoder ||
      typeof globalThis.DecompressionStream !== "function" ||
      (format === "gzip" && options.concatenatedGzip) ||
      (format === "deflate" && options.zlibDictionary !== undefined)) &&
    (format === "gzip" || format === "deflate" || format === "deflate-raw")
  ) {
    return decompressDeflate(source, format, options);
  }
  const limits = resolveLimits(options);
  const ledger = createFormatLedger(limits);
  const shared = options.ledger;
  const signal = options.signal;
  const maximum = options.maxChunkBytes ?? 65536;
  const inputBytes = options.inputChunkBytes ?? (mode === "compress" && options.parallelDeflate ? 65536 : 1024);
  const codecMaximum = options.maxCodecChunkBytes ?? 4 * 1024 * 1024;
  const outputBytes = options.outputChunkBytes ?? 65536;
  const frame = mode === "decompress" && (format === "gzip" || format === "deflate")
    ? new CompressionFrame(format)
    : undefined;
  for (const [name, value] of Object.entries({ maximum, inputBytes, codecMaximum, outputBytes })) {
    assertInteger(value, name);
    if (value === 0) throw new RangeError(`${name} must be positive.`);
  }
  if (inputBytes > 65536) throw new RangeError("Native codec inputChunkBytes cannot exceed 64 KiB.");
  if (!["gzip", "deflate", "deflate-raw", "brotli", "zstd"].includes(format)) {
    throw unsupported("Unknown compression profile.");
  }
  signal?.throwIfAborted();
  let writer: DeflateEncoder | undefined;
  const strategy = mode === "compress" ? options.compressionStrategy : undefined;
  const explicitPortable = mode === "compress" ? options.portableCompression : undefined;
  for (const value of [strategy, explicitPortable]) {
    if (value !== undefined && value !== "fixed" && value !== "stored") {
      throw new TypeError("Unknown DEFLATE compression strategy.");
    }
  }
  const native = options.native;
  const framedDeflate = format === "gzip" || format === "deflate" || format === "deflate-raw";
  const createEncoder = framedDeflate
    ? (strategy === "fixed" ? native?.createFixedDeflateEncoder : native?.createDeflateEncoder)?.bind(native)
    : undefined;
  let dictionary = mode === "compress" && options.zlibDictionary !== undefined
    ? prepareZlibDictionary(options.zlibDictionary)
    : undefined;
  const portable = explicitPortable ?? (createEncoder ? undefined : strategy);
  const parallelOptions = mode === "compress" ? options.parallelDeflate : undefined;
  if (
    dictionary && (format !== "deflate" || strategy === "stored" || explicitPortable === "stored")
  ) {
    throw unsupported("Preset dictionary encoding requires a fixed zlib writer.");
  }
  if (parallelOptions && (!framedDeflate || strategy === "stored" || explicitPortable === "stored")) {
    throw unsupported("Parallel compression requires fixed raw DEFLATE, zlib, or gzip.");
  }
  const parallel = parallelOptions && framedDeflate
    ? openParallelDeflate(
      format,
      parallelOptions,
      Math.min(codecMaximum, outputBytes),
      limits.maxOutputBytes,
      dictionary,
    )
    : undefined;
  const sourceBudget = Math.min(limits.maxSourceBytes, limits.maxDecodedBytes);
  const createPreset = dictionary && !parallel && !explicitPortable && sourceBudget <= 0xffffffff &&
      limits.maxOutputBytes <= 0xffffffff
    ? native?.createZlibDictionaryEncoder
    : undefined;
  const codec = parallel?.codec ?? (dictionary
    ? createPreset
      ? encodeForeign(() => {
        if (!writer) {
          writer = createPreset.call(native, dictionary!, {
            maxSourceBytes: sourceBudget,
            maxOutputBytes: limits.maxOutputBytes,
          });
          dictionary = undefined;
        }
        return writer;
      }, Math.min(codecMaximum, 16389))
      : encodeDeflate("deflate", "fixed", dictionary)
    : (mode === "compress" && portable === undefined && createEncoder && framedDeflate
      ? encodeForeign(() => {
        return writer ??= createEncoder(format, {
          maxSourceBytes: Math.min(sourceBudget, 0xffffffff),
          maxOutputBytes: Math.min(limits.maxOutputBytes, 0xffffffff),
        });
      }, Math.min(codecMaximum, 16389))
      : openCodec(format, mode, portable)));
  if (!createPreset) dictionary = undefined;
  let origin: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let decoded: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let originDone = false;
  let originFailed = false;
  let codecDone = false;
  let codecFailed = false;
  let stopped = false;
  let consumerCancelled = false;
  let input: Uint8Array = new Uint8Array();
  let inputOffset = 0;
  let output: Uint8Array = new Uint8Array();
  let outputOffset = 0;
  let pumping: Promise<void> | undefined;
  let originRetirement: Promise<void> | undefined;
  let retirement: Promise<readonly unknown[]> | undefined;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let demand = false;
  let wake: (() => void) | undefined;

  const reserve = (kind: keyof FormatWorkType, length: number): void => {
    ledger.reserve(kind, length);
    shared?.reserve(kind, length);
  };
  /** A native source rejection is already terminal; cancelling it again would repeat that same failure. */
  const retireOrigin = (reason?: unknown): Promise<void> =>
    originRetirement ??= (async () => {
      if (!origin) return;
      try {
        if (!originDone && !originFailed) await origin.cancel(reason);
      } finally {
        origin.releaseLock();
      }
    })();
  /** Never await this pipeline from its own feeder cancel hook: pipeTo waits for that hook to settle. */
  const retire = (reason?: unknown): Promise<readonly unknown[]> =>
    retirement ??= (async () => {
      stopped = true;
      dictionary = undefined;
      wake?.();
      wake = undefined;
      signal?.removeEventListener("abort", abort);
      const failures: unknown[] = [];
      // Abort claimed Worker jobs before cancelling a transform that might be awaiting their replies.
      const parallelRetirement = parallel?.close(reason).then(
        () => {},
        (error) => {
          failures.push(error);
        },
      );
      if (decoded) {
        try {
          if (!codecDone && !codecFailed) await decoded.cancel(reason);
        } catch (error) {
          failures.push(error);
        }
      } else {
        try {
          await codec.readable.cancel(reason);
        } catch (error) {
          failures.push(error);
        }
      }
      // pipeTo has an immediate rejection observer. Its primary codec/source error is
      // delivered by decoded.read(); origin cancellation failures are retained separately.
      await pumping?.catch(() => {});
      await parallelRetirement;
      try {
        writer?.[Symbol.dispose]();
      } catch (error) {
        failures.push(error);
      }
      try {
        await retireOrigin(reason);
      } catch (error) {
        failures.push(error);
      }
      try {
        decoded?.releaseLock();
      } catch (error) {
        failures.push(error);
      }
      input = new Uint8Array();
      output = new Uint8Array();
      return failures;
    })();
  const fail = async (reason: unknown): Promise<void> => {
    const cleanup = await retire(reason);
    if (!consumerCancelled) {
      try {
        await close([], [reason, ...cleanup]);
      } catch (error) {
        controller.error(error);
      }
    }
  };
  function abort(): void {
    void fail(signal?.reason);
  }

  /** Start only after output demand; one pipeTo owns native codec backpressure and all input writes. */
  const start = (): void => {
    origin = (typeof source === "function" ? source() : source).getReader();
    decoded = codec.readable.getReader();
    const feeder = new ReadableStream<Uint8Array<ArrayBuffer>>({
      async pull(feed) {
        try {
          // Native writers may finish a write before their readable queue drains.
          // Keep the next producer read behind demand for a new native output chunk.
          if (!demand && !stopped) {
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
          if (stopped) return;
          signal?.throwIfAborted();
          while (inputOffset === input.length) {
            reserve("requests", 1);
            let next: ReadableStreamReadResult<Uint8Array>;
            try {
              next = await origin!.read();
            } catch (error) {
              originFailed = true;
              throw error;
            }
            signal?.throwIfAborted();
            if (stopped) return;
            if (next.done) {
              originDone = true;
              feed.close();
              return;
            }
            if (!isBytes(next.value)) throw new TypeError("Compression source must yield native bytes.");
            input = toView(next.value);
            inputOffset = 0;
            reserve("sourceBytes", input.length);
            if (input.length > maximum) {
              throw new FormatError("budget-exceeded", "Compression producer chunk limit exceeded.");
            }
            frame?.input(input);
          }
          const length = Math.min(inputBytes, input.length - inputOffset);
          if (mode === "compress") reserve("decodedBytes", length);
          const bytes = toRequestBytes(input.subarray(inputOffset, inputOffset + length));
          inputOffset += length;
          feed.enqueue(bytes);
        } catch (error) {
          feed.error(error);
        }
      },
      cancel: retireOrigin,
    }, { highWaterMark: 0 });
    pumping = feeder.pipeTo(codec.writable);
    void pumping.catch(() => {});
  };

  return new ReadableStream<Uint8Array>({
    start(value) {
      controller = value;
      signal?.addEventListener("abort", abort, { once: true });
    },
    async pull(value) {
      try {
        signal?.throwIfAborted();
        if (stopped) return;
        if (!decoded) start();
        while (outputOffset === output.length) {
          let next: ReadableStreamReadResult<Uint8Array>;
          demand = true;
          wake?.();
          wake = undefined;
          try {
            next = await decoded!.read();
          } catch (error) {
            codecFailed = true;
            throw error;
          }
          demand = false;
          signal?.throwIfAborted();
          if (stopped) return;
          if (next.done) {
            codecDone = true;
            await pumping;
            frame?.finish();
            const cleanup = await retire();
            await close([], cleanup);
            value.close();
            return;
          }
          if (!isBytes(next.value)) throw new TypeError("Native codec must return native bytes.");
          output = toView(next.value);
          outputOffset = 0;
          if (mode === "decompress") reserve("decodedBytes", output.length);
          if (output.length > codecMaximum) {
            throw new FormatError("budget-exceeded", "Codec output chunk limit exceeded.");
          }
          frame?.output(output);
        }
        const length = Math.min(outputBytes, output.length - outputOffset);
        reserve("outputBytes", length);
        const bytes = output.subarray(outputOffset, outputOffset + length);
        outputOffset += length;
        value.enqueue(bytes);
      } catch (error) {
        await fail(error);
      }
    },
    async cancel(reason) {
      consumerCancelled = true;
      const cleanup = await retire(reason);
      await close([], cleanup);
    },
  }, { highWaterMark: 0 });
}

/** Prefer the host codec, including hosts that expose the constructor for only some formats. */
function openCodec(
  format: CompressionFormatType,
  mode: "compress" | "decompress",
  portable?: CompressionOptionsType["portableCompression"],
): ReadableWritablePair<Uint8Array, Uint8Array<ArrayBuffer>> {
  if (mode === "compress" && (format === "gzip" || format === "deflate" || format === "deflate-raw")) {
    return openDeflateEncoder(format, portable);
  }
  if (portable) throw unsupported("The portable encoder supports raw DEFLATE, zlib and gzip.");
  const Codec = mode === "compress" ? globalThis.CompressionStream : globalThis.DecompressionStream;
  if (typeof Codec === "function") {
    try {
      // Host declarations can lag support. The constructor checks the requested format.
      return new Codec(format as CompressionFormat);
    } catch {
      throw unsupported(`The native ${mode}ion codec does not support ${format}.`);
    }
  }
  throw unsupported(`Native ${mode}ion streams are unavailable.`);
}

/**
 * Native EOF is not enough on every engine. Keep a constant-size trailer and
 * checksum state so gzip CRC/size and zlib Adler32 are independently checked.
 * Raw DEFLATE has no trailer; native structural completion remains runtime-owned.
 */
class CompressionFrame {
  readonly #format: CompressionFormatType;
  readonly #tail: Uint8Array;
  readonly #prefix = new Uint8Array(2);
  #input = 0;
  #size = 0;
  #crc = 0xffffffff;
  #adler = 1;

  constructor(format: CompressionFormatType) {
    this.#format = format;
    this.#tail = new Uint8Array(format === "gzip" ? 8 : format === "deflate" ? 4 : 0);
  }

  input(bytes: Uint8Array): void {
    if (this.#format === "deflate-raw") return;
    for (const byte of bytes) {
      if (this.#input < 2) this.#prefix[this.#input] = byte;
      this.#tail[this.#input % this.#tail.length] = byte;
      this.#input++;
    }
    if (this.#format === "deflate" && this.#input >= 2) {
      zlibWindow(this.#prefix[0]!, this.#prefix[1]!);
    }
  }

  output(bytes: Uint8Array): void {
    if (this.#format === "gzip") {
      this.#crc = crc32(bytes, this.#crc);
      this.#size = (this.#size + bytes.length) >>> 0;
    } else if (this.#format === "deflate") {
      this.#adler = adler32(bytes, this.#adler);
    }
  }

  finish(): void {
    if (this.#format === "deflate-raw") return;
    if (this.#input < (this.#format === "gzip" ? 20 : 8)) {
      throw invalid("Compressed stream is shorter than its framing.");
    }
    const ordered = new Uint8Array(this.#tail.length);
    for (let index = 0; index < ordered.length; index++) {
      ordered[index] = this.#tail[(this.#input + index) % ordered.length]!;
    }
    const view = new DataView(ordered.buffer);
    if (this.#format === "gzip") {
      if (view.getUint32(0, true) !== ((this.#crc ^ 0xffffffff) >>> 0) || view.getUint32(4, true) !== this.#size) {
        throw new FormatError("checksum-mismatch", "Gzip CRC32 or ISIZE differs from decoded content.");
      }
    } else if (view.getUint32(0, false) !== this.#adler) {
      throw new FormatError("checksum-mismatch", "Zlib Adler32 differs from decoded content.");
    }
  }
}
