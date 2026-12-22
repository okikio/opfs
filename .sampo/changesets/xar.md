---
npm/@okikio/opfs: minor
---

Preview Apple-profile XAR members with separate TOC, archived-byte and extracted-byte checksum evidence.

```ts
import { createBlobSource } from "@okikio/opfs/source";
import { openXar } from "@okikio/opfs/archive/xar";

export async function previewXar(bytes: ArrayBuffer, subtle: SubtleCrypto): Promise<Uint8Array> {
  const archive = await openXar(createBlobSource(new Blob([bytes])), { subtle });
  const entry = archive.entries.find(({ path, type }) =>
    path === "hello.txt" && (type === "file" || type === "hardlink")
  );
  if (!entry) throw new Error("hello.txt is absent");
  const preview = await archive.read(entry.id, { length: Math.min(entry.data?.size ?? 0, 128) });
  console.log(archive.toc, preview.archived, preview.extracted, preview.work);
  return preview.bytes;
}
```

Node-API, C ABI, FFI, and private Wasm also index buffered archives and read named member ranges. With the TypeScript
native facade, call `indexXar(archive)` to find paths and their extents, then call `readXar` with a path and decoded
range. Open the FFI facade with `{ xarIndex: true, xar: true }` to enable both operations.

For several ranges in one archive, use `readXarBatch` on Node-API or FFI, or `opfs_xar_batch` in C. The batch verifies
one index, optionally uses up to four native lanes, and returns ordered receipts after every selection succeeds. Enable
`{ xarBatch: true }` to load the FFI symbol.

Preview Apple BZip2 members with the same range API. The decoder verifies the full BZip2 stream before returning the
requested bytes, including on restricted TypeScript hosts.

XAR also reads libarchive LZMA-Alone members, including the unknown-size streams emitted by `bsdtar`. Each read checks
the packed extent and decoded length before returning the selected bytes.

Preview libarchive's indexed XZ members. XAR checks the complete stream and its block checks, including blocks outside
the preview, before it returns bytes.

Use `indexXarAt` and `readXarAt` on Node-API or open the FFI facade with `{ xarAt: true }` to read a stable snapshot
through an exact synchronous callback. These calls can preview a stored member beyond 4 GiB without materializing the
archive, and preserve the original source failure.

Read several previews from one caller-owned snapshot with `readXarBatchAt`. Enable `{ xarBatchAt: true }` when opening
FFI, or call `opfs_xar_batch_at` from C. The positional batch verifies one index and returns ordered receipts only after
all selections succeed.

Private scalar and SIMD Wasm loaders read positional batches from an async stable byte source. The raw, inline and
gzip-embedded builds pull only the planned source ranges, and a failed or cancelled batch returns no previews.

Read positional XAR batches in a dedicated Worker with `readXarBatchWorker`. Keep the byte source with the caller and
transfer exact ranges or use one reusable SharedArrayBuffer slot. The Worker can decode in pure TypeScript or private
Wasm. Use `archive.readBatch` to run the portable path directly.

Use `readSharedXarBatchAt` for up to four positional previews in one imported Wasm memory. Each lane has its own stack
and thread-local state. The caller keeps the byte source, and the batch discards its arena on failure.

Preview an extended attribute by exact name using the `attribute` option or a per-selection attribute in a batch. The
reader returns opaque bytes and checksum evidence for the attribute. It leaves the file body and host metadata alone.

Read an archive hardlink by its own path or entry ID. The preview uses the original file body and its checksum evidence,
even when the alias appears first. Named attributes still belong to the entry you selected.

See the [XAR guide](docs/archive/xar.md) for caller-owned resources, finite work and unsupported profiles.
