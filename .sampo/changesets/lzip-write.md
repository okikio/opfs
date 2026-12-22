---
npm/@okikio/opfs: patch
---

Write Lzip version 1 archives in pure TypeScript with `writeLzip` from `@okikio/opfs/archive/lzip`. The writer accepts a
stable byte source and yields complete members in source order, with a fresh LZMA dictionary, end marker, size trailer
and CRC for each member.

Set `memberBytes` to control how much plaintext one member holds. The default is 1 MiB, with an 8 MiB ceiling. A reader
can index the output and decode each member independently. An empty source produces one valid empty member. An
interrupted write can leave a valid prefix of the intended file, so publish the destination only after iteration
finishes.

Pass `{ native }` to use private-memory Wasm, a compatible Node-API addon, or a C ABI backend opened with
`{ lzipWrite: true }`. Both scalar and SIMD Wasm builds support raw, inline and gzip delivery. Each native call writes
one complete member synchronously within the remaining output budget. If the backend does not expose a Lzip writer, the
portable implementation still handles the request.

```ts
import { writeLzip } from "@okikio/opfs/archive/lzip";
import type { Native } from "@okikio/opfs/native/types";
import { createByteSource } from "@okikio/opfs/source";

export async function pack(bytes: Uint8Array, native?: Native) {
  const source = createByteSource(bytes);
  const members = await Array.fromAsync(
    writeLzip(source, { ...(native && { native }), maxOutputBytes: 8 * 1024 * 1024 }),
  );
  return new Blob(members, { type: "application/lzip" });
}
```

Native C consumers can write one member with `opfs_lzip_write_member` from `opfs_lzip.h`. Pass caller-owned output
storage and use the positive return value as the exact member length. A negative status leaves the destination
untouched. The caller can retry with a larger buffer when the input and output bounds permit it.

Use `writeLzipBuffered` when the complete input is already in memory and you need one owned archive. A compatible
Node-API backend or a C ABI backend opened with `{ lzipWriteParallel: true }` uses up to four native lanes. The call
joins every lane before exposing the archive, so an output-limit failure yields no partial result. The portable fallback
uses the same member boundaries. The buffered API caps input and output at 64 MiB and admits up to 65,536 members. C
callers can use `opfs_lzip_write_parallel` with caller-owned storage.

```ts
import { writeLzipBuffered } from "@okikio/opfs/archive/lzip";
import type { Native } from "@okikio/opfs/native/types";

export function packBuffered(bytes: Uint8Array, native: Native) {
  return writeLzipBuffered(bytes, { native, workers: 4, memberBytes: 1024 * 1024 });
}
```

Use `writeLzipWorkers` for concurrent writes with independent dedicated Workers. The default encoder is TypeScript and
the default transport transfers private copies of the input. Set `transport: "shared"` to reuse ordinary shared input
buffers in an isolated browser. Both transports return owned member bytes in source order. To use private-memory Wasm,
set `backend: "wasm"` and pass a Wasm loader to `serveLzipWriteWorker` in the Worker entrypoint. This form uses one Wasm
instance per Worker.

```ts
/// <reference lib="webworker" />

import { serveLzipWriteWorker } from "@okikio/opfs/archive/lzip";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveLzipWriteWorker(globalThis, () => createEmbeddedWasmNative("scalar"));
```

```ts
import { writeLzipWorkers } from "@okikio/opfs/archive/lzip";
import { createByteSource } from "@okikio/opfs/source";

export function packWithWorkerPool(input: Uint8Array, signal: AbortSignal) {
  return writeLzipWorkers(createByteSource(input), {
    backend: "wasm",
    createWorker: () => new Worker(new URL("./lzip.worker.ts", import.meta.url), { type: "module" }),
    signal,
  });
}
```

For concurrent writes in an isolated browser, use `writeSharedLzip` and the shared-memory Wasm build. Each Worker uses a
separate stack and request span in the same memory. A slow member delays publication of later members so the archive
stays in source order. Stop through the provided signal or close the iterator to retire the Workers. `memberBytes` and
`workers` together determine whether the worst-case spans fit. Use smaller members or fewer Workers if the arena refuses
the request.

```ts
// lzip.worker.ts
import { serveSharedLzipWriteWorker } from "@okikio/opfs/native/shared";

serveSharedLzipWriteWorker(globalThis);
```

```ts
// pack.ts
import { compileEmbeddedSharedWasm, writeSharedLzip } from "@okikio/opfs/native/shared";
import { createByteSource } from "@okikio/opfs/source";

export async function packWithWorkers(input: Uint8Array, signal: AbortSignal) {
  const module = await compileEmbeddedSharedWasm("simd");
  const members = await Array.fromAsync(writeSharedLzip(createByteSource(input), {
    module,
    createWorker: () => new Worker(new URL("./lzip.worker.ts", import.meta.url), { type: "module" }),
    workers: 2,
    signal,
  }));
  return new Blob(members, { type: "application/lzip" });
}
```
