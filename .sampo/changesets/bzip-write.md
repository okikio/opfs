---
npm/@okikio/opfs: minor
---

Use `createBzipEncoder` from `@okikio/opfs/codec/bzip` to stream one BZh1 member from a stable byte source. The portable
writer bounds source blocks and output chunks, includes block and member checksums, and exposes a terminal work receipt.

To use a loaded OPFS Node-API addon, pass it to `createNodeNative` from `@okikio/opfs/native/node` and give the result
to `createBzipEncoder(source, { encoderBackend: "native", native })`. The same stream and work receipt report
completion, budget refusal and cancellation.

A shared library can use the same encoder option through `createFfiNative(path, host, { bzipWrite: true })`.

Use the same native encoder option with the scalar or SIMD private Wasm loader. The file, raw embedded, and gzip
embedded loaders all expose the bounded Rust writer.

For portable encoding off the calling thread, register `serveBzipWriteWorker` in a dedicated module Worker and pass its
factory through the encoder's `worker` option. Set `workers` to allow up to four concurrent blocks within the work and
memory budgets. The encoder commits blocks in source order and retires each Worker on completion or early stop.

Worker pools can also prepare blocks in private scalar or SIMD Wasm. Select `backend: "wasm"` in the encoder's Worker
options and pass a private Wasm loader as the second argument to `serveBzipWriteWorker` in each endpoint.

With an isolated browser, use `backend: "shared-wasm"` and a compiled shared artifact to run preparations in one
imported memory. Register `serveSharedBzipWriteWorker` in each dedicated Worker.
