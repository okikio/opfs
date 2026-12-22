/** Admission and status mapping shared by native DEFLATE adapters. @module */
import { isBytes, toView } from "../bytes.ts";
import { prepareZlibDictionary, type ZlibDictionaryType } from "../codec/zlib.ts";
import { FormatError } from "../format/error.ts";

/** Decodes one exact raw, zlib or gzip stream. Framed reads check their checksums. */
export type DeflateRead = (
  source: Uint8Array,
  format: DeflateFormat,
  length: number,
) => Uint8Array;

/** Encodes one stored raw DEFLATE, zlib or gzip stream within an optional encoded byte limit. */
export type DeflateWrite = (
  source: Uint8Array,
  format: DeflateFormat,
  maxOutputBytes?: number,
) => Uint8Array;

/**
 * Encodes one complete fixed-match stream synchronously. The worker limit is positive.
 * The native encoder starts at most four workers and processes small inputs sequentially.
 */
export type DeflateParallelWrite = (
  source: Uint8Array,
  format: DeflateFormat,
  workers: number,
  maxOutputBytes?: number,
) => Uint8Array;

/** Encode one complete fixed zlib stream with a caller-supplied dictionary and bounded native workers. */
export type ZlibDictionaryParallelWrite = (
  source: Uint8Array,
  dictionary: Uint8Array,
  workers: number,
  maxOutputBytes?: number,
) => Uint8Array;

/** Capture the dictionary and reserve room for its identifier before allocating the result. */
export function admitZlibDictionaryParallel(
  source: Uint8Array,
  dictionary: Uint8Array,
  workers: number,
  maxOutputBytes?: number,
) {
  admitDeflateWorkers(workers);
  const preset = prepareZlibDictionary(dictionary);
  const { bytes, length } = admitDeflateWrite(source, "deflate", maxOutputBytes, true, preset.history.length ? 4 : 0);
  return { bytes, length, ...preset };
}

/** Check the worker limit before crossing the native u32 boundary. */
export function admitDeflateWorkers(workers: number): void {
  if (!Number.isInteger(workers) || workers < 1 || workers > 0xffff_ffff) {
    throw new RangeError("Invalid DEFLATE worker limit.");
  }
}

/** Validate the exact stored length or reserve a bounded fixed output before allocating. */
export function admitDeflateWrite(
  source: Uint8Array,
  format: DeflateFormat,
  maxOutputBytes = 32 * 1024 * 1024,
  fixed = false,
  extraHeader = 0,
) {
  if (!isBytes(source)) throw new TypeError("DEFLATE input must be readable bytes.");
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new RangeError("Invalid DEFLATE output limit.");
  }
  const mode = deflateMode(format);
  const bytes = toView(source);
  if (bytes.length > 16 * 1024 * 1024) checkDeflateStatus(-10);
  const length = storedSize(format, bytes.length) + extraHeader;
  if ((fixed ? storedSize(format, 0) - 3 + extraHeader : length) > maxOutputBytes) checkDeflateStatus(-10);
  return { bytes, mode, length: Math.min(length, maxOutputBytes) };
}

/** Each full 16 KiB block and the mandatory final block carry a five-byte header. */
function storedSize(format: DeflateFormat, length: number): number {
  const framing = format === "gzip" ? 18 : format === "deflate" ? 6 : 0;
  return length + (Math.floor(length / 16384) + 1) * 5 + framing;
}

/** The fixed ABI returns its actual extent on success, or a negative status. */
export function fixedWritten(result: number, capacity: number): number {
  if (result < 0) checkDeflateStatus(result);
  if (!Number.isInteger(result) || result <= 0 || result > capacity) {
    throw new TypeError("The DEFLATE writer returned an invalid encoded size.");
  }
  return result;
}

export function admitDeflate(source: Uint8Array, format: Parameters<DeflateRead>[1], length: number) {
  if (!isBytes(source)) throw new TypeError("DEFLATE input must be readable bytes.");
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError("Invalid DEFLATE decoded length.");
  const bytes = toView(source);
  if (bytes.length > 32 * 1024 * 1024 || length > 16 * 1024 * 1024) checkDeflateStatus(-10);
  return { bytes, mode: deflateMode(format) };
}

/** One raw stream or one zlib or gzip member. */
export type DeflateFormat = "deflate-raw" | "deflate" | "gzip";

/** Largest block budget understood by every DEFLATE stream decoder. */
export const maxDeflateBlocks = 1_048_576;

/** Cumulative limits for a foreign stream, with byte counts up to 2³²−1. */
export interface DeflateLimits {
  /** Maximum compressed input for a decoder or original input for a writer, in bytes. */
  readonly maxSourceBytes?: number;
  /** Maximum number of bytes the decoder may expand before refusing the input. */
  readonly maxDecodedBytes?: number;
  /** Maximum number of blocks admitted over the whole operation. */
  readonly maxBlocks?: number;
}

/** An owned decoder. Dispose it if the consumer stops before verified EOF. */
export interface DeflateDecoder extends Disposable {
  /**
   * Both span sizes must be at most 64 KiB. Resubmit the unconsumed input after "output".
   * Mark the actual EOF span, including an empty span, with finalInput. Output is provisional until "done".
   */
  step(input: Uint8Array, outputBytes: number, finalInput?: boolean): {
    readonly read: number;
    readonly bytes: Uint8Array;
    readonly status: "input" | "output" | "done";
  };
}

/** Open one independent, bounded DEFLATE stream. */
export type CreateDeflateDecoder = (format: DeflateFormat, limits?: DeflateLimits) => DeflateDecoder;

/** Open a resumable decoder with one budget for all gzip members. */
export type CreateGzipMembersDecoder = (limits?: DeflateLimits) => DeflateDecoder;

/** Open a zlib stream with the identifier and retained suffix of a caller-supplied dictionary. */
export type CreateZlibDictionaryDecoder = (dictionary: ZlibDictionaryType, limits?: DeflateLimits) => DeflateDecoder;

/** Check prepared dictionary metadata before passing it through a binding. */
export function admitZlibDictionary({ id, history }: ZlibDictionaryType) {
  if (!Number.isInteger(id) || id < 0 || id > 0xffffffff || !isBytes(history)) {
    throw new TypeError("Invalid prepared zlib dictionary.");
  }
  const suffix = toView(history);
  if (suffix.length > 32768) throw new RangeError("The prepared dictionary exceeds the zlib history window.");
  return { id, suffix };
}

/** Decoder-only selector declared by the Rust binding. */
export const GZIP_MEMBERS = 3;

/** Cumulative limits for a foreign DEFLATE encoder. Byte limits are unsigned 32-bit counts. */
export interface DeflateEncodeLimits {
  /** Maximum compressed input for a decoder or original input for a writer, in bytes. */
  readonly maxSourceBytes?: number;
  /** Maximum number of bytes the operation may produce, including format overhead for writers. */
  readonly maxOutputBytes?: number;
  /** Maximum number of blocks admitted over the whole operation. */
  readonly maxBlocks?: number;
}

/** Stateful DEFLATE encoder with the same progress and disposal protocol as the decoder. */
export type DeflateEncoder = DeflateDecoder;

/** Open one bounded raw, zlib or gzip encoding stream. */
export type CreateDeflateEncoder = (format: DeflateFormat, limits?: DeflateEncodeLimits) => DeflateEncoder;

/** Open a fixed zlib writer with the identifier and retained dictionary suffix. */
export type CreateZlibDictionaryEncoder = (
  dictionary: ZlibDictionaryType,
  limits?: DeflateEncodeLimits,
) => DeflateEncoder;

/** Charge the additional DICTID before opening the foreign writer. */
export function admitZlibDictionaryEncodeStream(dictionaryBytes: number, limits?: DeflateEncodeLimits) {
  const args = admitDeflateEncodeStream("deflate", limits, true);
  if (dictionaryBytes && args[2] < 12) checkDeflateStatus(-10);
  return args;
}

export function admitDeflateEncodeStream(format: DeflateFormat, limits: DeflateEncodeLimits = {}, fixed = false) {
  const args = admitDeflateStream(format, {
    maxSourceBytes: limits.maxSourceBytes ?? 64 * 1024 * 1024,
    maxDecodedBytes: limits.maxOutputBytes ?? 16 * 1024 * 1024,
    maxBlocks: limits.maxBlocks ?? maxDeflateBlocks,
  });
  if (args[2] < storedSize(format, 0) - (fixed ? 3 : 0) || args[3] === 0) checkDeflateStatus(-10);
  return args;
}

function deflateMode(format: DeflateFormat): number {
  switch (format) {
    case "deflate-raw":
      return 0;
    case "deflate":
      return 1;
    case "gzip":
      return 2;
    default:
      throw new TypeError("Unknown DEFLATE framing.");
  }
}

/** Validate before passing integers through a u32 binding. */
export function admitDeflateStream(format: DeflateFormat, limits: DeflateLimits = {}) {
  return admitDeflateLimits(deflateMode(format), limits);
}

/** Use the distinct decoder-only selector after the backend advertises it. */
export function admitGzipMembersStream(limits: DeflateLimits = {}) {
  return admitDeflateLimits(GZIP_MEMBERS, limits);
}

function admitDeflateLimits(mode: number, limits: DeflateLimits) {
  const values = [
    mode,
    limits.maxSourceBytes ?? 64 * 1024 * 1024,
    limits.maxDecodedBytes ?? 64 * 1024 * 1024,
    limits.maxBlocks ?? maxDeflateBlocks,
  ] as const;
  if (
    values.some((value) => !Number.isInteger(value) || value < 0 || value > 0xffffffff) || values[3] > maxDeflateBlocks
  ) {
    throw new RangeError("Invalid DEFLATE stream limits.");
  }
  return values;
}

/** Validate one step before allocating foreign buffers. */
export function admitDeflateStep(input: Uint8Array, capacity: number, finalInput: boolean): Uint8Array {
  if (!isBytes(input) || typeof finalInput !== "boolean") throw new TypeError("Invalid DEFLATE stream input.");
  const bytes = toView(input);
  if (bytes.length > 65536 || !Number.isInteger(capacity) || capacity < 0 || capacity > 65536) {
    throw new RangeError("DEFLATE input and output spans cannot exceed 64 KiB.");
  }
  return bytes;
}

/** Decode a foreign step status and ensure reported progress fits the supplied spans. */
export function deflateStep(status: number, read: number, length: number, input: number, capacity: number) {
  if (status < 0) checkDeflateStatus(status);
  const name = (["input", "output", "done"] as const)[status];
  if (
    name === undefined || !Number.isInteger(read) || read < 0 || read > input ||
    !Number.isInteger(length) || length < 0 || length > capacity ||
    (name === "input" && read !== input) || (name === "output" && length !== capacity) ||
    (name === "done" && read !== input)
  ) throw new TypeError("DEFLATE binding returned invalid stream progress.");
  return name;
}

/** Translate the shared bounded decode status without reinterpreting unknown host failures. */
export function checkDeflateStatus(status: number): void {
  switch (status) {
    case 0:
      return;
    case -1:
      throw new TypeError("The DEFLATE stream is closed.");
    case -2:
      throw new RangeError("Invalid DEFLATE binding range.");
    case -10:
      throw new FormatError("budget-exceeded", "DEFLATE exceeds its admitted work or buffered profile.");
    case -11:
      throw new FormatError("invalid-archive", "DEFLATE framing, size or final input span is invalid.");
    case -12:
      throw new FormatError("checksum-mismatch", "DEFLATE frame checksum failed.");
    case -13:
      throw new FormatError("unsupported-profile", "A preset zlib dictionary is required.");
    case -14:
      throw new Error("A native DEFLATE worker could not finish encoding.");
    default:
      throw new Error(`DEFLATE binding returned unexpected status ${status}.`);
  }
}
