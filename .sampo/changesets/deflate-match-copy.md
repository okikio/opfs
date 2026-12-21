---
npm/@okikio/opfs: patch
---

Speed up Rust raw DEFLATE, zlib, and gzip reads through the native and Wasm backends by copying history matches in
spans. Limits, verification, and streaming boundaries stay the same.
