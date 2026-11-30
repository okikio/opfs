/** Compressed TAR: stream a TAR archive through a native Web codec, or scan one, with separate layer budgets. @module */
import { close } from "../../close.ts";
import { createFormatLedger } from "../../format/budget.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import { codecStream, decompressStream } from "../../codec/native.ts";
import type { CompressionFormatType, CompressionOptionsType } from "../../codec/native.ts";
import { createTarStream, scanTar } from "./stream.ts";
import type {
  TarScanOptionsType,
  TarScanType,
  TarVisitorType,
  TarWriteEntryType,
  TarWriteOptionsType,
} from "./stream.ts";

/** Separate layer budgets keep compressed acquisition distinct from TAR parsing and selected output. */
export interface CompressedTarOptionsType {
  /** Cancels acquisition, TAR traversal and the final decoder/footer drain. Combined with layer signals. */
  readonly signal?: AbortSignal;
  /** Options for the decompression. */
  readonly compression?: CompressionOptionsType;
  /** Options for the TAR reader. */
  readonly tar?: TarScanOptionsType;
}

/** Independent TAR production/codec policies, with one combined cancellation authority. */
export interface CompressedTarWriteOptionsType {
  /** Cancels both TAR production and compression. Combined with layer signals. */
  readonly signal?: AbortSignal;
  /** Options for the compression. */
  readonly compression?: CompressionOptionsType;
  /** Options for the TAR writer. */
  readonly tar?: TarWriteOptionsType;
}

/** TAR traversal and compression EOF/checksum scope are separate observations. */
export interface CompressedTarScanType extends TarScanType {
  /** The compression format and its checks. */
  readonly compression: {
    readonly format: CompressionFormatType;
    /** Native EOF after TAR end; gzip/zlib checksums passed. Raw EOF does not independently prove DEFLATE completeness. */
    readonly complete: boolean;
    readonly integrity: "gzip-crc32" | "zlib-adler32" | "none" | "pending";
    readonly work: FormatWorkType;
  };
}

/** Stream TAR output directly into a native codec; no archive materialization or resumable checkpoint. */
export function createCompressedTar(
  entries: AsyncIterable<TarWriteEntryType> | Iterable<TarWriteEntryType>,
  format: CompressionFormatType,
  options: CompressedTarWriteOptionsType = {},
): ReadableStream<Uint8Array> {
  const signal = joinedSignal(options.signal, options.tar?.signal, options.compression?.signal);
  return codecStream(
    () => createTarStream(entries, { ...options.tar, ...(signal === undefined ? {} : { signal }) }),
    format,
    "compress",
    { ...options.compression, ...(signal === undefined ? {} : { signal }) },
  );
}

/**
 * Visit a compressed TAR sequentially. A complete TAR scan drains the native decoder to EOF,
 * including trailing TAR record padding, so a damaged gzip/zlib footer cannot hide after TAR end blocks.
 * Returning false cancels without this drain and reports a pending checksum.
 */
export async function scanCompressedTar(
  source: ReadableStream<Uint8Array>,
  format: CompressionFormatType,
  visit: TarVisitorType,
  options: CompressedTarOptionsType = {},
): Promise<CompressedTarScanType> {
  const ledger = createFormatLedger(options.compression);
  const signal = joinedSignal(options.signal, options.tar?.signal, options.compression?.signal);
  const shared = options.compression?.ledger;
  const accounting: FormatLedger = {
    reserve(kind, length) {
      ledger.reserve(kind, length);
      shared?.reserve(kind, length);
    },
    inspect: () => ledger.inspect(),
  };
  const output = decompressStream(source, format, {
    ...options.compression,
    ...(signal === undefined ? {} : { signal }),
    ledger: accounting,
  });
  const reader = output.getReader();
  let done = false;
  let readerFailed = false;
  let failed = false;
  let primary: unknown;
  // TAR cancels its borrowed bridge after its end marker. This owner retains the
  // decoder until the full scan drains the footer or an incomplete/error path retires it.
  const bridge = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await reader.read();
        if (next.done) {
          done = true;
          controller.close();
        } else controller.enqueue(next.value);
      } catch (error) {
        readerFailed = true;
        controller.error(error);
      }
    },
  }, { highWaterMark: 0 });
  try {
    const result = await scanTar(bridge, visit, { ...options.tar, ...(signal === undefined ? {} : { signal }) });
    if (result.complete) {
      while (true) {
        let next: ReadableStreamReadResult<Uint8Array>;
        try {
          next = await reader.read();
        } catch (error) {
          readerFailed = true;
          throw error;
        }
        if (next.done) {
          done = true;
          break;
        }
      }
    }
    return {
      ...result,
      compression: {
        format,
        complete: result.complete && done,
        integrity: !done
          ? "pending"
          : format === "gzip"
          ? "gzip-crc32"
          : format === "deflate"
          ? "zlib-adler32"
          : "none",
        work: ledger.inspect(),
      },
    };
  } catch (error) {
    failed = true;
    primary = error;
    throw error;
  } finally {
    // Preserve a delivered primary failure. A cancelled prefix has no complete
    // checksum scope, even if the producer happened to prefetch the footer.
    await close([
      async () => {
        try {
          if (!done && !readerFailed) await reader.cancel(failed ? primary : undefined);
        } finally {
          reader.releaseLock();
        }
      },
    ], failed ? [primary] : []);
  }
}

/** One cancellation authority reaches every stage, including footer work after the TAR visitor finishes. */
function joinedSignal(...values: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const signals = values.filter((value): value is AbortSignal => value !== undefined);
  return signals.length > 1 ? AbortSignal.any(signals) : signals[0];
}
