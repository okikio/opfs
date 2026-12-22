/** Compile-only Snappy writer contracts from an installed artifact. */
import { type ByteSource, type SnappyWriteOptionsType, writeSnappy } from "@okikio/opfs/archive/snappy";
import { type SnappyWriteWorkerOptionsType, writeSnappyWorkers } from "@okikio/opfs/archive/snappy";
import { type SharedSnappyWriteOptionsType, writeSharedSnappy } from "@okikio/opfs/native/shared";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

declare const source: ByteSource;
declare const worker: SnappyWriteWorkerOptionsType;
declare const shared: SharedSnappyWriteOptionsType;
declare const options: SnappyWriteOptionsType;

const portable: AsyncIterable<Uint8Array<ArrayBuffer>> = writeSnappy(source, options);
const threaded: AsyncIterable<Uint8Array<ArrayBuffer>> = writeSnappyWorkers(source, worker);
const sharedPackets: AsyncIterable<Uint8Array<ArrayBuffer>> = writeSharedSnappy(source, shared);
const native = await createEmbeddedWasmNative("simd");
const nativePackets: AsyncIterable<Uint8Array<ArrayBuffer>> = writeSnappy(source, { native });

// @ts-expect-error The writer requires an exact byte-range source.
writeSnappy(new Uint8Array());
// @ts-expect-error Worker configuration must provide an owned dedicated Worker factory.
writeSnappyWorkers(source, { transport: "shared" });
// @ts-expect-error Only stored or fast strategies are valid.
writeSnappy(source, { strategy: "slow" });

void [portable, threaded, sharedPackets, nativePackets];
