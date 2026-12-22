/** Stream one verified DEFLATE sequence through a dedicated Worker and imported Wasm memory. @module */
import type { WorkerMessageScope } from "../../worker/request.ts";
import { decompressDeflate, type OpenRemoteDeflateType } from "../../codec/inflate.ts";
import type { CompressionOptionsType } from "../../codec/native.ts";
import type { DedicatedWorkerType } from "../../worker/request.ts";
import {
  admitDeflateStep,
  admitDeflateStream,
  admitGzipMembersStream,
  admitZlibDictionary,
  type DeflateFormat,
  deflateStep,
  GZIP_MEMBERS,
} from "../deflate.ts";
import { createSharedArena, openSharedLane, sharedBuffer } from "./arena.ts";
import { createStreamLane, openSharedStream, serveSharedStream, type SharedStreamLaneType } from "./stream.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";

export type { DeflateFormat } from "../deflate.ts";

const operation = "opfs_deflate_step";
const kind = "deflate-read";

/** Shared Wasm lane and decode budgets for a bounded buffered DEFLATE operation. */
export interface SharedDeflateReadOptionsType
  extends Omit<CompressionOptionsType, "native" | "parallelDeflate" | "compressionStrategy" | "portableCompression"> {
  /** A compiled scalar or SIMD artifact that imports shared memory. Each stream owns its arena. */
  readonly module: WebAssembly.Module;
  /** A fresh, trusted Worker running the DEFLATE reader service. The stream owns its termination. */
  readonly createWorker: () => DedicatedWorkerType;
  /** Bound one input publication. Defaults to 64 KiB to reduce Worker round trips. */
  readonly inputChunkBytes?: number;
  /** Maximum time for one decode reply, including the first lane startup. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

interface LaneType extends SharedStreamLaneType {
  readonly args: ReturnType<typeof admitDeflateStream>;
  readonly dictionary?: { readonly id: number; readonly address: number; readonly length: number };
}

interface ExportsType {
  readonly opfs_deflate_open: (...args: LaneType["args"]) => number;
  readonly opfs_deflate_gzip_members?: () => number;
  readonly opfs_zlib_dictionary_open?: (
    id: number,
    suffix: number,
    length: number,
    input: number,
    output: number,
    blocks: number,
  ) => number;
  readonly opfs_deflate_step: (
    handle: number,
    input: number,
    length: number,
    output: number,
    capacity: number,
    final: number,
    receipt: number,
  ) => number;
  readonly opfs_close: (handle: number) => number;
}

/** Give the Worker its own stack, TLS and handle. Each step preserves the decoder's existing history. */
function openLane(lane: LaneType) {
  const wasm = openSharedLane(lane, operation) as unknown as ExportsType;
  const [format, input, output, blocks] = lane.args;
  if (format === GZIP_MEMBERS && wasm.opfs_deflate_gzip_members?.() !== GZIP_MEMBERS) {
    throw new TypeError("This shared Wasm artifact lacks concatenated gzip decoding.");
  }
  const preset = lane.dictionary;
  const openPreset = wasm.opfs_zlib_dictionary_open;
  if (preset && !openPreset) throw new TypeError("This shared Wasm artifact lacks preset zlib decoding.");
  const handle = preset
    ? openPreset!(preset.id, preset.address, preset.length, input, output, blocks)
    : wasm.opfs_deflate_open(format, input, output, blocks);
  if (!handle) throw new TypeError("The shared Wasm decoder could not open a stream.");
  return {
    step({ length, capacity, final }: { length: number; capacity: number; final: boolean }) {
      return wasm.opfs_deflate_step(handle, lane.input, length, lane.output, capacity, Number(final), lane.receipt);
    },
    close() {
      if (wasm.opfs_close(handle) !== 0) throw new TypeError("The shared Wasm decoder could not close its stream.");
    },
  };
}

/** Serve one sequential raw DEFLATE, zlib or gzip stream on a trusted, dedicated Worker. */
export function serveSharedDeflateWorker(scope: WorkerMessageScope): () => void {
  return serveSharedStream(scope, kind, openLane);
}

type ProfileType = Parameters<OpenRemoteDeflateType>[0];

/** Reserve all host-visible spans before the Worker starts. None are reclaimed while it runs. */
function createLane(module: WebAssembly.Module, profile: ProfileType): LaneType {
  const args = profile.concatenated
    ? admitGzipMembersStream(profile.limits)
    : admitDeflateStream(profile.format, profile.limits);
  const arena = createSharedArena(module, operation);
  const preset = profile.dictionary && admitZlibDictionary(profile.dictionary);
  const dictionary = preset && {
    id: preset.id,
    address: arena.allocate(preset.suffix.length, 16),
    length: preset.suffix.length,
  };
  const lane: LaneType = {
    ...createStreamLane(arena, profile.inputCapacity, profile.outputCapacity, 8),
    args,
    ...(dictionary ? { dictionary } : {}),
  };
  if (preset && dictionary) {
    new Uint8Array(sharedBuffer(lane.memory), dictionary.address, dictionary.length).set(preset.suffix);
  }
  return lane;
}

function openRemote(
  { module, createWorker }: SharedDeflateReadOptionsType,
  profile: ProfileType,
  timeout: number,
): ReturnType<OpenRemoteDeflateType> {
  const session = openSharedStream(
    kind,
    "shared DEFLATE",
    createWorker,
    timeout,
    () => createLane(module, profile),
    8,
    (code, receipt, copy, length, capacity) => {
      const view = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength);
      const read = view.getUint32(0, true);
      const written = view.getUint32(4, true);
      const status = deflateStep(code, read, written, length, capacity);
      return { read, bytes: copy(written), status };
    },
  );
  return {
    step: (input, capacity, final) => session.step(admitDeflateStep(input, capacity, final), capacity, final),
    close: session.close,
  };
}

/**
 * Decode one source on demand with one Worker and a bounded shared linear-memory arena.
 * Chunks own their output. Successful closure verifies exact EOF and the applicable trailer.
 */
export function decompressSharedDeflate(
  source: ReadableStream<Uint8Array>,
  format: DeflateFormat,
  options: SharedDeflateReadOptionsType,
): ReadableStream<Uint8Array> {
  admitDeflateStream(format);
  const { module, createWorker, replyTimeoutMs = 30_000, ...decodeOptions } = options;
  if (!Number.isInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 0x7fff_ffff) {
    throw new RangeError("Invalid shared DEFLATE Worker reply timeout.");
  }
  return decompressDeflate(
    source,
    format,
    { ...decodeOptions, inputChunkBytes: decodeOptions.inputChunkBytes ?? 65536 },
    (profile) => openRemote({ module, createWorker }, profile, replyTimeoutMs),
  );
}
