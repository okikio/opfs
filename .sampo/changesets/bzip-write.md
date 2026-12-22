---
npm/@okikio/opfs: minor
---

Use `createBzipEncoder` from `@okikio/opfs/codec/bzip` to stream one BZh1 member from a stable byte source. The portable
writer bounds source blocks and output chunks, includes block and member checksums, and exposes a terminal work receipt.

To use a loaded OPFS Node-API addon, pass it to `createNodeNative` from `@okikio/opfs/native/node` and give the result
to `createBzipEncoder(source, { encoderBackend: "native", native })`. The same stream and work receipt report
completion, budget refusal and cancellation.

A shared library can use the same encoder option through `createFfiNative(path, host, { bzipWrite: true })`.
