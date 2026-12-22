/** Loads the imported-memory Wasm artifacts and exposes bounded Worker reads and writes. @module */
import { decodeWasmText, unpackWasm, verifyWasm } from "./compressed.ts";
import type { WasmVariantType } from "./embedded.ts";
export { serveSharedBzipWriteWorker } from "./shared/bzip-write.ts";
export { serveSharedBzipBlockWorker } from "./shared/bzip-block.ts";
export { createSharedBzipDecoder, serveSharedBzipWorker, type SharedBzipOptionsType } from "./shared/bzip.ts";
export {
  decompressSharedDeflate,
  serveSharedDeflateWorker,
  type SharedDeflateReadOptionsType,
} from "./shared/inflate.ts";
export {
  createSharedLegacyLz4Decoder,
  createSharedLz4Decoder,
  createSharedLz4SequenceDecoder,
  serveSharedLz4Worker,
  type SharedLegacyLz4OptionsType,
  type SharedLz4OptionsType,
  type SharedLz4SequenceOptionsType,
} from "./shared/lz4.ts";
export {
  createSharedParallelLegacyLz4Decoder,
  createSharedParallelLegacyLz4Encoder,
  createSharedParallelLz4Decoder,
  createSharedParallelLz4Encoder,
  createSharedParallelLz4SequenceDecoder,
  serveSharedLz4BlockWorker,
  serveSharedLz4EncodeWorker,
  type SharedParallelLegacyLz4EncoderOptionsType,
  type SharedParallelLegacyLz4OptionsType,
  type SharedParallelLz4EncoderOptionsType,
  type SharedParallelLz4OptionsType,
  type SharedParallelLz4SequenceOptionsType,
} from "./shared/lz4-block.ts";
export {
  readSharedSnappy,
  serveSharedSnappyWorker,
  serveSharedSnappyWriteWorker,
  type SharedSnappyOptionsType,
  type SharedSnappyWriteOptionsType,
  writeSharedSnappy,
} from "./shared/snappy.ts";
export { readSharedLzipBatch, serveSharedLzipWorker, type SharedLzipOptionsType } from "./shared/lzip.ts";
export { serveSharedLzipWriteWorker, type SharedLzipWriteOptionsType, writeSharedLzip } from "./shared/lzip-write.ts";
export { readSharedXz, serveSharedXzWorker, type SharedXzOptionsType, type XzRangeType } from "./shared/xz.ts";
export { readSharedXarBatchAt, type SharedXarAtOptionsType } from "./shared/xar-positional.ts";
export {
  indexSharedXar,
  readSharedXar,
  readSharedXarBatch,
  serveSharedXarWorker,
  type SharedXarOptionsType,
  type SharedXarRangeType,
} from "./shared/xar.ts";

/** Compile one raw shared module supplied as bytes or a response. Each operation creates its own memory. */
export async function compileSharedWasm(source: BufferSource | Response): Promise<WebAssembly.Module> {
  return await WebAssembly.compile(source instanceof Response ? await source.arrayBuffer() : source);
}

/** Verify and compile a shipped shared module without fetching a raw Wasm asset. */
export async function compileEmbeddedSharedWasm(
  variant: WasmVariantType = "scalar",
  delivery: "gzip" | "inline" | "gzip-ascii85" = "gzip",
): Promise<WebAssembly.Module> {
  if (delivery === "gzip") {
    const { embedded } = await import("./shared/bytes.ts");
    return await compileSharedWasm(await unpackWasm(embedded[variant]));
  }
  if (delivery === "gzip-ascii85") {
    const [{ embedded }, { decodeAscii85 }] = await Promise.all([
      import("./shared/ascii85-bytes.ts"),
      import("@std/encoding/ascii85"),
    ]);
    return await compileSharedWasm(await unpackWasm(embedded[variant], decodeAscii85));
  }
  const { embedded } = await import("./shared/raw-bytes.ts");
  const entry = embedded[variant];
  return await compileSharedWasm(await verifyWasm(entry, decodeWasmText(entry.raw)));
}

export type { WorkerMessageScope } from "../worker/request.ts";

export type { SharedLz4WorkerOptionsType } from "./shared/lz4.ts";
export type { XarSelectionType } from "./xar.ts";
