/** Compile-only buffered Lzip contracts from the installed package. */
import {
  type DedicatedWorkerType,
  type LzipBufferedOptionsType,
  type LzipBufferedWriteOptionsType,
  type LzipWriteOptionsType,
  type LzipWriteWorkerOptionsType,
  readLzipBuffered,
  serveLzipWriteWorker,
  type WorkerMessageScope,
  writeLzip,
  writeLzipBuffered,
  writeLzipWorkers,
} from "@okikio/opfs/archive/lzip";
import {
  readSharedLzipBatch,
  type SharedLzipOptionsType,
  type SharedLzipWriteOptionsType,
  writeSharedLzip,
} from "@okikio/opfs/native/shared";
import type { Native } from "@okikio/opfs/native/types";
import type { ByteSource } from "@okikio/opfs/source";

declare const source: Uint8Array;
const options: LzipBufferedOptionsType = { maxOutputBytes: 47, native: { backend: "pure" } };
const output: Promise<Uint8Array> = readLzipBuffered(source, options);
// @ts-expect-error Buffered decoding accepts bytes, not a ByteSource.
readLzipBuffered({ size: 0, read: () => Promise.resolve(new Uint8Array()) });
void output;

declare const archive: ByteSource;
declare const shared: SharedLzipOptionsType;
const selected: Promise<Uint8Array<ArrayBuffer>[]> = readSharedLzipBatch(archive, [1, 0], shared);
// @ts-expect-error Positional selections use numeric member indices.
readSharedLzipBatch(archive, ["1"], shared);
void selected;

declare const native: Native;
const limits: LzipWriteOptionsType = { memberBytes: 65536, maxOutputBytes: 131072, native };
const packets: AsyncIterable<Uint8Array<ArrayBuffer>> = writeLzip(archive, limits);
// @ts-expect-error Member size is counted in plaintext bytes.
writeLzip(archive, { memberBytes: "65536" });
void packets;

declare const sharedWrite: SharedLzipWriteOptionsType;
const sharedPackets: AsyncIterable<Uint8Array<ArrayBuffer>> = writeSharedLzip(archive, sharedWrite);
void sharedPackets;

const bufferedLimits: LzipBufferedWriteOptionsType = { native, workers: 4 };
const buffered: Promise<Uint8Array<ArrayBuffer>> = writeLzipBuffered(source, bufferedLimits);
void buffered;

declare function createWorker(): DedicatedWorkerType;
const dedicated: LzipWriteWorkerOptionsType = { createWorker, workers: 1, transport: "transfer" };
declare const scope: WorkerMessageScope;
const detach: () => void = serveLzipWriteWorker(scope);
const workerPackets: AsyncIterable<Uint8Array<ArrayBuffer>> = writeLzipWorkers(archive, dedicated);
void detach;
void workerPackets;
