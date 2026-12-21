---
npm/@okikio/opfs: patch
---

Pass a loaded native backend to compressStream or createCompressedTar to write raw DEFLATE, zlib, or gzip stored blocks
incrementally. The stream closes the native writer after EOF or cancellation, and direct C ABI, Node-API, and Wasm
callers can step a writer with bounded buffers.
