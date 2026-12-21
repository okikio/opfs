/** Stream one verified DEFLATE sequence through a dedicated Worker and imported Wasm memory. @module */
import { decompressDeflate, type OpenRemoteDeflateType } from "../../codec/inflate.ts";
import type { CompressionOptionsType } from "../../codec/native.ts";
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import {
  admitDeflateStep,
  admitDeflateStream,
  admitGzipMembersStream,
  admitZlibDictionary,
  type DeflateFormat,
  deflateStep,
  GZIP_MEMBERS,
} from "../deflate.ts";
import { createSharedArena, openSharedLane, sharedBuffer, type SharedLaneType } from "./arena.ts";

const operation = "opfs_deflate_step";
const kind = "deflate-read";

type ScopeType = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;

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

interface LaneType extends SharedLaneType {
  readonly input: number;
  readonly output: number;
  readonly inputCapacity: number;
  readonly outputCapacity: number;
  readonly state: number;
  readonly receipt: number;
  readonly args: ReturnType<typeof admitDeflateStream>;
  readonly dictionary?: { readonly id: number; readonly address: number; readonly length: number };
}

interface JobType {
  readonly kind: typeof kind;
  readonly index: number;
  readonly length: number;
  readonly capacity: number;
  readonly final: boolean;
  readonly lane?: LaneType;
}

interface ReplyType {
  readonly index: number;
  readonly status?: number;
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
  let handle = preset
    ? openPreset!(preset.id, preset.address, preset.length, input, output, blocks)
    : wasm.opfs_deflate_open(format, input, output, blocks);
  if (!handle) throw new TypeError("The shared Wasm decoder could not open a stream.");
  const state = new Int32Array(sharedBuffer(lane.memory), lane.state, 2);

  function close(): void {
    if (handle) {
      const current = handle;
      handle = 0;
      if (wasm.opfs_close(current) !== 0) throw new TypeError("The shared Wasm decoder could not close its stream.");
    }
  }

  return {
    step({ length, capacity, final }: JobType) {
      if (
        !handle || typeof final !== "boolean" ||
        !Number.isInteger(length) || length < 0 || length > lane.inputCapacity ||
        !Number.isInteger(capacity) || capacity < 0 || capacity > lane.outputCapacity ||
        Atomics.exchange(state, 0, 0) !== 1 || Atomics.load(state, 1) !== 0
      ) throw new TypeError("The shared DEFLATE Worker received an invalid input span.");
      const status = wasm.opfs_deflate_step(
        handle,
        lane.input,
        length,
        lane.output,
        capacity,
        Number(final),
        lane.receipt,
      );
      if (status < 0 || status === 2) close();
      // Release the output and receipt before publishing completion. Only the owner reads them.
      Atomics.store(state, 0, status);
      Atomics.store(state, 1, 1);
      return status;
    },
    close,
  };
}

/** Serve one sequential raw DEFLATE, zlib or gzip stream on a trusted, dedicated Worker. */
export function serveSharedDeflateWorker(scope: ScopeType): () => void {
  let active: ReturnType<typeof openLane> | undefined;
  let next = 0;
  function stop(): void {
    scope.removeEventListener("message", receive);
    const stream = active;
    active = undefined;
    stream?.close();
  }
  function receive({ data }: MessageEvent<JobType>): void {
    if (data?.kind !== kind) return;
    try {
      if (data.index !== next || Boolean(data.lane) !== (next === 0)) {
        throw new TypeError("The shared DEFLATE Worker received a job out of sequence.");
      }
      if (data.lane) active = openLane(data.lane);
      const status = active!.step(data);
      next++;
      if (status < 0 || status === 2) stop();
      scope.postMessage({ index: data.index, status } satisfies ReplyType);
    } catch {
      try {
        stop();
      } finally {
        scope.postMessage({ index: data.index } satisfies ReplyType);
      }
    }
  }
  scope.addEventListener("message", receive);
  return stop;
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
    ...arena.lane(),
    input: arena.allocate(profile.inputCapacity, 16),
    output: arena.allocate(profile.outputCapacity, 16),
    state: arena.allocate(8, 4),
    receipt: arena.allocate(8, 4),
    inputCapacity: profile.inputCapacity,
    outputCapacity: profile.outputCapacity,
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
  const lifetime = new AbortController();
  let session: { lane: LaneType; worker: DedicatedWorkerType } | undefined;
  let next = 0;
  let opening: ProfileType | undefined = profile;
  let retirement: Promise<void> | undefined;
  return {
    async step(input, capacity, final) {
      const bytes = admitDeflateStep(input, capacity, final);
      lifetime.signal.throwIfAborted();
      if (!session) {
        const lane = createLane(module, opening!);
        opening = undefined;
        session = { lane, worker: createWorker() };
        lifetime.signal.throwIfAborted();
      }
      const { worker, lane } = session;
      if (bytes.length > lane.inputCapacity || capacity > lane.outputCapacity) {
        throw new RangeError("A shared DEFLATE step exceeds its allocated spans.");
      }
      const index = next++;
      const buffer = sharedBuffer(lane.memory);
      const state = new Int32Array(buffer, lane.state, 2);
      // The stream pump waits for completion before posting another input span.
      new Uint8Array(buffer, lane.input, bytes.length).set(bytes);
      Atomics.store(state, 1, 0);
      Atomics.store(state, 0, 1);
      const job: JobType = {
        kind,
        index,
        length: bytes.length,
        capacity,
        final,
        ...(index === 0 ? { lane } : {}),
      };
      return await requestWorker(worker, job, "shared DEFLATE", lifetime.signal, timeout, (data: ReplyType) => {
        if (data?.index !== index || Atomics.load(state, 1) !== 1 || Atomics.load(state, 0) !== data.status) {
          throw new TypeError("Invalid shared DEFLATE Worker reply.");
        }
        // Rust's allocator can grow memory during open or step. Reacquire the buffer before copying output.
        const buffer = sharedBuffer(lane.memory);
        const receipt = new DataView(buffer, lane.receipt, 8);
        const read = receipt.getUint32(0, true);
        const written = receipt.getUint32(4, true);
        const status = deflateStep(data.status, read, written, bytes.length, capacity);
        return { read, bytes: new Uint8Array(buffer, lane.output, written).slice(), status };
      });
    },
    close(reason) {
      lifetime.abort(reason);
      opening = undefined;
      return retirement ??= Promise.resolve().then(async () => {
        // A factory may abort before returning the Worker. Look it up after the factory has unwound.
        const active = session;
        session = undefined;
        await active?.worker.terminate();
        // Retire the arena as a unit. An interrupted Worker may have held a Wasm allocator lock.
      });
    },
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
