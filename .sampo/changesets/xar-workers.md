---
npm/@okikio/opfs: minor
---

Read bounded Apple XAR member previews off the calling thread with `readXarWorker` and `serveXarWorker`. A portable
Worker accepts an explicit `SubtleCrypto` capability, while a private Wasm Worker accepts a loader. Both can consume
transferred or ordinary shared input. Use `readSharedXar` and `serveSharedXarWorker` with compiled shared Wasm to read
through imported linear memory. All three paths retire the dedicated Worker and report archived and extracted member
checksums separately. The [XAR guide](docs/archive/xar.md) shows the caller and Worker entrypoints.
