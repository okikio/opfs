---
npm/@okikio/opfs: patch
---

Read multiple verified XZ ranges through dedicated workers sharing one Wasm input snapshot. The caller receives owned
buffers in request order and each operation retires its workers on failure or cancellation.
