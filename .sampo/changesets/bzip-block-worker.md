---
npm/@okikio/opfs: minor
---

BZip2 streams can run inverse BWT and CRC verification in up to four dedicated Workers using transferred or ordinary
shared buffers. Pass a fresh Worker factory as `verificationWorker` and initialize the endpoint with
`serveBzipBlockWorker`. Framing, budgets, and output stay with the stream.

Select `backend: "wasm"` and initialize the Worker with a private Wasm backend to run verification in Rust.

Select `backend: "shared-wasm"` with `serveSharedBzipBlockWorker` to verify the tables in place in imported Wasm memory.
