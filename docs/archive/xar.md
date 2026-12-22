# Preview selected files in Apple-profile XAR archives

`openXar()` reads the compressed XML table of contents (TOC), builds a bounded file index, and then reads only selected
members from the archive's heap. It reads archive bytes without extracting to a host directory or following symlinks.
The caller supplies a stable byte source and keeps its resources available while the index is used.

```ts
import { createBlobSource } from "@okikio/opfs/source";
import { openXar } from "@okikio/opfs/archive/xar";

export async function previewXar(bytes: ArrayBuffer, subtle: SubtleCrypto): Promise<Uint8Array> {
  const archive = await openXar(createBlobSource(new Blob([bytes])), { subtle });
  const entry = archive.entries.find((entry) => entry.type === "file" && entry.path === "hello.txt");
  if (!entry) throw new Error("hello.txt is absent");
  const preview = await archive.read(entry.id, { length: Math.min(entry.data?.size ?? 0, 128) });
  console.log(archive.toc, preview.archived, preview.extracted, preview.work);
  return preview.bytes;
}
```

The caller supplies `SubtleCrypto` explicitly for checksum verification; the library does not discover a global crypto
capability. An application can pass its native `crypto.subtle`. Without this capability, default TOC verification of a
checksummed archive fails clearly. `verifyToc: false` permits inspection with pending TOC evidence, and
`read(..., { verify: false })` permits pending member evidence. Code 0 TOCs and members without checksums need no crypto
capability.

An entry's heap offset is relative to the end of the table of contents. Add the heap start to find the encoded bytes.
The archived digest covers those bytes before decompression. The extracted digest covers the bytes produced by the
codec. TOC verification establishes a separate scope and does not verify either member digest.

The default read verifies every provided supported member checksum over its **complete** byte sequence. A 128-byte
preview can therefore read and hash a whole selected file. It does not read other files. Set `verify: false` explicitly
when selective stored ranges matter more than complete checksum verification. That result reports provided checksums as
`pending`, including for an empty range. Compressed members always decode fully to validate framing and declared size;
their prefixes do not provide compressed random access.

```ts
import type { ByteSource } from "@okikio/opfs/source";
import { openXar } from "@okikio/opfs/archive/xar";

export async function storedMember(source: ByteSource, subtle: SubtleCrypto): Promise<ByteSource> {
  const archive = await openXar(source, { subtle });
  const entry = archive.entries.find((entry) =>
    entry.type === "file" && entry.data?.encoding === "application/octet-stream"
  );
  if (!entry) throw new Error("No stored regular file is available");
  return archive.source(entry.id, { maxSourceBytes: 1_048_576, maxOutputBytes: 1_048_576 });
}
```

`source()` exposes exact ranges from stored ordinary files. It has a cumulative per-source budget and retains physical
provenance in an unambiguous JSON identity tuple when the original source has an identity. A source read does **not**
verify a whole-member checksum. Compose this source with another archive reader to preview an embedded stored archive.
Compressed member sources, link traversal, and a public decoded stream are deferred. `read()` returns a bounded buffer.

## Format profile and checksum scopes

The explicit `apple-v1` profile requires a 28-byte big-endian header and version 1. Header checksum codes 0/1/3/4 mean
none/SHA-1/SHA-256/SHA-512. Code 2 (MD5), other codes, and larger headers fail before TOC allocation. This is
deliberate: [historical XAR documentation](https://github.com/mackyle/xar/wiki/xarformat) gives code 3 a different
named-hash-header meaning. The implementation does not guess between these dialects. The Apple source pinned below and
native fixture headers establish this profile.

The TOC is zlib-compressed UTF8 XML. Its checksum covers the **compressed TOC bytes**, with the expected digest stored
at a TOC-declared heap extent. Header algorithm, XML algorithm, digest length, and extent must agree. The checksum
status is `verified`, `pending` when `verifyToc: false`, or `not-provided` for code 0. A matching checksum detects
inconsistency; it does not establish trusted authorship. Signatures and certificates are not verified.

Each entry exposes its declared checksum labels and hexadecimal values in `checksums`. Each member's `archived-checksum`
covers stored heap bytes. `extracted-checksum` covers decoded bytes. `read()` reports these separately, never combining
them into a claim about the entire archive. SHA-1 is supported for format interoperability and is not a modern
authenticity mechanism. Unknown member digest labels remain inert metadata; verification refuses them before member I/O.
Explicit `verify: false` leaves their status pending. MD5 verification is not implemented.

Heap `offset` and `length` identify stored bytes, and `size` is the decoded length. Stored `application/octet-stream`
data requires equal stored and decoded lengths. Apple's `application/x-gzip` members carry zlib streams. XAR uses
`DecompressionStream` for zlib when available. On restricted runtimes the TypeScript decoder verifies the zlib trailer
and reads without a preset dictionary.

Apple's `application/x-bzip2` members carry one BZip2 stream. The portable TypeScript and Rust readers verify block and
stream CRCs and require exact decoded size and physical EOF. These checks apply even with `verify: false`, which
controls the separate XAR member digests. The TypeScript reader charges BZip2 transform and replay work to the read's
decoded budget. The Rust reader also caps BZip2 block count, scratch memory, intermediate bytes, and decoder steps. A
compressed preview decodes the entire member before returning the requested bytes. BZip2 members remain outside the
random-access source API.

Libarchive uses `application/x-lzma` for LZMA-Alone members. A known size in the codec header must match the TOC. An
unknown size requires a codec end marker, and both forms must consume the exact packed extent and produce the declared
number of bytes. The member reader admits dictionaries up to 8 MiB and bounds range decisions and decoder work.
LZMA-Alone supplies structural termination only. The two XAR digests supply member integrity when declared and verified.
Encryption, inline content, and whole-heap transforms remain open format profiles.

Libarchive labels an indexed XZ member `application/x-xz`. The XAR reader admits up to 32 MiB of packed XZ data and
requires the XZ Index size to match the XAR TOC. The supported profile is one XZ stream with one LZMA2 filter per block
and none, CRC32, CRC64, or SHA-256 block checks. The reader decodes every block, including zero-output blocks and blocks
outside the preview. It verifies any stored block check even with `verify: false`. That option controls the separate XAR
member digests. The TypeScript reader charges inner format metadata and decode work to the outer read without fetching
the already captured packed extent again.

File IDs and logical paths must be unique. Names are single UTF8 components; empty names, dot components, slash,
backslash, control characters, and encoded-name attributes are refused. Paths are metadata, never host destinations.
Only directories may contain nested file elements. A hardlink alias names an original hardlink by its archive file ID,
so either entry can come first in the TOC. Open refuses missing or chained targets and aliases that declare a second
payload. Read an alias by its own entry ID or path. The read uses the original's extent, checksums and work limits,
including a zero-length body when the original is empty. In Cargo, `Entry::data` describes the entry's own declaration.
Use `Index::data(ordinal)` or `RangeIndex::data(ordinal)` to look up the effective body extent. TypeScript and the
foreign index packet expose the effective extent on both entries.

A symlink, directory or special entry can be inspected as metadata. Each entry owns its extended attributes, including
aliases that share another entry's body. Reads return opaque bytes without applying xattrs, restoring permissions or
ownership, following a URL, or fetching external content. Exact shared heap extents can also represent coalesced bytes.
A physical range alone does not prove unique file ownership.

Pass `{ attribute: "com.example.label" }` to `archive.read(entry.id, options)` to preview that exact extended attribute.
Put `attribute` on each applicable selection in a batch. Offsets and lengths are relative to the decoded attribute, and
the two checksum statuses describe only its bytes. Missing or duplicate names fail before acquiring the attribute's
payload. A stored attribute can also supply a bounded `archive.source(entry.id, { attribute })`. This can read an
attribute carried on a link entry without following the link.

Node-API, FFI, Wasm and the Worker batches accept a per-selection `attribute`. Native `readXar` and `readXarAt` take it
in the options. Cargo can use `ReadTarget::Attribute` with an entry ordinal and attribute ordinal. The C ABI and raw
Wasm use flag bit 1 for an attribute selector made of a UTF-8 path, NUL byte, and UTF-8 attribute name. Neither field
may be empty or exceed 4096 UTF-8 bytes. A batch can include plain file paths alongside attribute selectors. Use the
same exact-width receipts and positional source rules as for file bodies.

## Limits, work and resource ownership

| Policy               | Default | Implementation ceiling or meaning                                         |
| -------------------- | ------- | ------------------------------------------------------------------------- |
| `maxTocBytes`        | 1 MiB   | 8 MiB compressed TOC                                                      |
| `maxXmlBytes`        | 1 MiB   | 8 MiB decoded UTF8                                                        |
| `maxXmlTokens`       | 20000   | 30000 `<` tokens, admitted before XML tree creation                       |
| XML depth/attributes | 64/128  | Parser-enforced before admitting deeper elements/extra attributes         |
| `maxEntries`         | 10000   | Includes links/directories                                                |
| File nesting         | 32      | Logical directory depth                                                   |
| `maxPathBytes`       | 4096    | Complete UTF8 path; UTF16 preflight precedes encoding                     |
| `maxMetadataBytes`   | 4 MiB   | TOC UTF8 + full path UTF8 + 256/entry + 128/EA, a retained-index estimate |
| `maxVerifyBytes`     | 1 MiB   | 16 MiB per whole checksum input                                           |
| `maxMemberBytes`     | 16 MiB  | 64 MiB complete decoded member; complete stored inputs also cap at 64 MiB |

DTD/entity declarations and namespaces are refused. The existing `@std/xml` parser owns XML syntax and built-in entity
decoding. XAR's direct-child authority fields reject duplicates and nested scalar injection; an EA offset cannot become
a file offset through a descendant lookup. The compressed and decoded TOC lengths are admitted before allocation.
Markup-token and XML byte limits bound tree construction; metadata limits bound index admission. These are finite
policy/implementation limits, not exact JavaScript heap or CPU guarantees.

Every open/read uses `FormatLimitsType` source/request/decoded/output accounting. Opening policy is also cumulative
across subsequent reads. An explicit caller ledger can span nested readers. Aggregate source reservations precede
collection-buffer allocation. `decodedBytes` includes decoded material and complete checksum inputs; `outputBytes`
counts only returned preview bytes. Compressed reads retain a complete stored buffer and complete decoded buffer, then
copy the selected result. WebCrypto digest inputs require another bounded copy. Native codecs have opaque internal
buffers; limits admit output after native allocation and do not prove a native peak-memory ceiling.

Default whole-file checksum verification can exceed preview policy even for a tiny requested result. Raise the relevant
finite limit, use a smaller member, or explicitly select `verify: false`. Cancellation remains a failure, not checksum
success. Native codec readers and producer pipelines retire before the read settles; the original byte source is never
closed. Opening/read signals are borrowed; an explicit read signal overrides the opening signal. A source read combines
its captured signal with its per-read signal. Source methods, size, identity and stability are captured when opened.
Missing stability evidence requires explicit `allowUnverifiedSource: true` and does not become snapshot assurance.

## Independent evidence and remaining scope

Cargo's `opfs_core::xar::Header::read` validates the fixed header using the source length and the caller's TOC limits.
Fetch `Header::toc_range`, allocate `Header::xml_bytes` bytes, and call `Header::decode_toc` with that buffer and a
reusable 32 KiB history buffer. It validates the zlib frame and yields borrowed UTF-8 text. Cargo and WASI compare the
complete text against the independently decoded Apple fixture. XML indexing, the heap-stored TOC digest, member reads,
and foreign bindings build on that decoder.

Enable Cargo feature `xar` for `opfs_core::xar::Index::open`. Pass an immutable archive slice, a reusable 32 KiB history
buffer, and `IndexLimits`. The index borrows the slice and owns its file metadata. Opening verifies the compressed TOC
digest when declared and leaves payload bytes untouched. Open a member with `Index::read`, using its position in
`entries()`, a logical byte range, and a destination exactly the width of that range. Stored previews with checksums
disabled borrow only the selected source bytes. Compressed or verified reads admit the complete work first. A failed
read leaves the destination unchanged. Each receipt reports the archived and extracted checksum scopes independently.

The opt-in feature uses roxmltree 0.21.3 with its defaults disabled for XML syntax and entity handling, and RustCrypto
SHA-1 0.11 with defaults disabled for legacy checksum interoperability. The XML preflight limits tags to 30,000, nesting
to 64 levels, and attributes to 128 per tag before tree construction. DTDs and namespaces are outside the profile. The
preflight bounds work separately from the parser's node limit and the retained-index budget. Indexing and selected reads
are covered in Cargo and WASI.

On native Rust builds, enable `threads` with `xar` to call `Index::read_parallel`. Pass 1 to 64 `Selection` values with
entry ordinals, decoded offsets, and output lengths. `BatchLimits` defaults to one lane and accepts up to four. It
applies the normal member policy plus totals for packed bytes, decoded bytes, and returned bytes. The defaults are 64
MiB packed, 64 MiB decoded, and 16 MiB returned. Each total has an implementation ceiling of 64 MiB. Repeated selections
count separately because each read performs its own verification and decode.

The call admits all selections before touching member payloads. Each lane borrows the immutable archive and reuses its
own 32 KiB history buffer. A successful result returns owned bytes and the usual checksum receipts in selection order.
On failure the call waits for all started lanes, drops partial results, and returns a batch error. A read error includes
its selection position. Use one lane for small previews to avoid thread startup. Parallel lanes borrow an in-memory
`Index`. Use `RangeIndex::read_batch` for serial callbacks against a positional source.

For a file or remote snapshot, use `opfs_core::xar::RangeIndex::open` with the source length and an exact positional
callback. Keep the callback tied to the same snapshot until the index is dropped. Opening requests just the header,
compressed TOC, and declared digest, in spans of at most 64 KiB. A stored preview with verification disabled requests
only the chosen bytes. Verified or compressed reads collect the selected member within the same byte limits as the slice
reader. The callback owns short-read retries and cancellation. An error from the callback is returned as
`SourceError::Read`, and the caller's destination remains unchanged. This callback is synchronous. The private Wasm host
API described below accepts an asynchronous source.

C consumers can include `crates/ffi/include/opfs_xar.h` and link the native OPFS library. Call `opfs_xar_read` with an
immutable archive buffer, an exact UTF-8 member path, a decoded range, and a writable 16-byte receipt buffer. It builds
and releases the index on each call. The buffered contract accepts up to 64 MiB of archive input and a selected output
of up to 16 MiB, subject to the Rust default TOC and member work limits. Flag zero verifies the member checksums. Set
`OPFS_XAR_SKIP_MEMBER_CHECKSUMS` to skip those checks while retaining TOC verification. The header defines the status
values and receipt layout. Compile and run the C consumer with `mise run build:native` followed by
`node tools/native/xar-c.ts`.

For the TypeScript FFI facade, pass `{ xar: true }` as the third argument to `createFfiNative`. Then call
`native.readXar(archive, "hello.txt", 9, 7)` to read seven decoded bytes and get the work and checksum receipt. Pass
`{ verify: false }` as the fifth argument to leave member checksums pending. Dispose the native library when finished.

Use `readXarBatch(archive, selections, options)` through Node-API or FFI when several ranges share one archive. For
example, pass `[{ path: "hello.txt", offset: 9, length: 7 }, { path: "empty", offset: 0, length: 0 }]` and
`{ workers: 2 }`. The FFI facade loads the batch symbol with `{ xarBatch: true }`. A native library or addon built with
`threads` accepts 1 to 64 selections and returns an array of independently owned byte buffers and receipts in the same
order. One lane is the default. The call is synchronous and blocks its caller until the lanes finish. It verifies member
checksums by default and limits the combined returned bytes to 16 MiB. A failed call throws before returning any
results.

A C caller can send the same request through `opfs_xar_batch`. The header describes the exact little-endian request
records and result buffer. Provide space for 16 receipt bytes per selection plus the sum of selection lengths. A failure
leaves the entire destination unchanged, including selections that finished before a later failure.

Use `indexXar(archive)` on the Node-API or private Wasm facade to discover entries before calling `readXar`. The FFI
facade loads this operation with `{ xarIndex: true }`, independently of the read option. Indexing verifies the
compressed TOC digest when declared and returns the heap offset, path and type, payload extents, and separate archived
and extracted digest declarations. Extended attributes are metadata. Indexing reads no member payload.

Use `indexXarAt(source)` and `readXarAt(source, path, offset, length, options)` through Node-API or the FFI facade when
the archive is too large to load into a byte array. Enable `{ xarAt: true }` when opening the FFI library. The source
supplies a fixed `size` and a synchronous `read(offset, length)` method. Keep the same archive snapshot available
through the call. Each read returns exactly the requested bytes or throws. The reader can reuse its input buffer after a
callback returns because the native facade copies that span before continuing.

Callbacks run on the caller's thread and request at most 64 KiB at a time. Indexing reads metadata only. A stored
preview with `{ verify: false }` reads only its selected payload range. Verified reads and compressed reads may need to
traverse the full member. The facade preserves the original source failure, including a thrown JavaScript value. Use the
portable range API for async sources such as Fetch or Blob.

The corresponding C functions are `opfs_xar_index_at` and `opfs_xar_read_at`. The C callback receives an absolute 64-bit
file offset and a short-lived destination. It returns the number of bytes written or a negative value on failure. A
short or oversized count also returns `OPFS_XAR_SOURCE`, preserving the caller's destination and receipt. Keep source
state in the callback context. Node-API and JavaScript FFI accept offsets up to JavaScript's safe-integer limit.
Node-API indexes in one call. The FFI facade uses the two-call C index sizing contract, so the metadata reads are
repeated.

Call `readXarBatchAt(source, selections, { verify: true })` when several previews share one stable snapshot. Node-API
exposes this method directly. Open the FFI library with `{ xarBatchAt: true }` to load its C counterpart. Both use one
verified index, accept up to 64 selections and preflight every range and the combined decode and output limits before
the first member read. Callbacks run serially on the caller's thread. Results follow the input order and each preview
has its own transferable buffer. A failure throws before the batch returns results.

`opfs_xar_batch_at` uses the existing C batch packet and exact destination capacity, with the positional callback and
context in place of the buffered input. A source failure leaves every receipt and preview untouched. Rust callers with
an open `RangeIndex` can reuse it across multiple `read_batch` calls and receive the failed selection's index and
original transport error.

The private Wasm loaders also expose `readXarBatchAt(source, selections, { verify, signal })`. Pass a stable async
`ByteSource`, such as a Blob source or a provider-enforced snapshot. Wasm verifies the TOC and plans each selection.
JavaScript fetches only the requested extents in chunks of at most 64 KiB. The active stored member is assembled before
its decoder runs. An abort, short read, or checksum failure closes the batch and publishes no previews. Raw, inline, and
gzip-embedded scalar and SIMD modules share this interface.

```ts
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createBlobSource } from "@okikio/opfs/source";

export async function previewXar(file: Blob, signal: AbortSignal): Promise<Uint8Array> {
  using native = await createEmbeddedWasmNative();
  const [preview] = await native.readXarBatchAt(
    createBlobSource(file),
    [{ path: "hello.txt", offset: 0, length: 4 }],
    { signal },
  );
  return preview!.bytes;
}
```

The raw Wasm protocol adds five exports. `opfs_xar_batch_header` admits the fixed header and returns the compressed TOC
width. `opfs_xar_batch_open` opens a handle from the header, compressed TOC and the C batch request packet.
`opfs_xar_batch_next` emits the next 12-byte range record, a little-endian u64 offset and u32 length. A declared TOC
digest is requested before any member. `opfs_xar_batch_offer` accepts the exact requested bytes, including an empty
range, and advances the batch. When `next` returns zero, `opfs_xar_batch_result` copies the completed packet to an
exactly sized allocation. Close the handle with `opfs_close` on success or failure. Reacquire linear memory views after
calls that can grow memory.

The C function `opfs_xar_index` returns a positive packet width. Call with zero capacity to size the output and again
with a destination of that width. Each call verifies the index. Short destinations are preserved and receive the
required width as the return value. The packet is capped at 8 MiB. It starts with four ASCII bytes `XARI`, then
little-endian 32-bit values for version (1), TOC checksum code, heap offset, and entry count. The body has one record
per entry in TOC order:

- File ID, path, and type as UTF-8 fields, each prefixed by its little-endian 32-bit byte count.
- A 32-bit payload presence flag (0 or 1), then the effective payload data record when present.
- A 32-bit attribute count, then each attribute name as a UTF-8 field followed by its data record.

Data records contain three little-endian 64-bit integers (heap-relative offset, stored length, decoded size), an
encoding field, and the archived and extracted digests in that order. Each digest starts with an algorithm field. A
zero-length algorithm means that the digest is absent. A present algorithm is followed by a byte count and the raw
digest bytes. No record depends on a Rust or C struct layout. The TypeScript facade refuses extents it cannot represent
exactly as JavaScript numbers.

`createNodeNative(addon)` and the private Wasm loaders expose the same `readXar` call and receipt. The addon borrows
ordinary ArrayBuffer input while reading. The Wasm adapter copies the archive and path into linear memory and returns
owned output bytes before freeing its allocations. File, inline, and gzip-embedded loaders use the same buffered
contract. The scalar and SIMD artifact checks exercise equivalent XAR reads across those loader paths.

Use `readXarWorker` from `@okikio/opfs/archive/xar` to read one selection in a fresh dedicated Worker. The entrypoint
installs `serveXarWorker` with either an explicit `SubtleCrypto` capability for the portable reader or an `openNative`
factory returning a disposable private Wasm reader. The default transfer mode posts a copy of the input. The `shared`
transport posts an immutable snapshot in a regular SharedArrayBuffer. Both modes transfer owned output bytes back, with
archived and extracted checksum statuses. In the browser, shared transport requires cross-origin isolation.

```ts
import { serveXarWorker } from "@okikio/opfs/archive/xar";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveXarWorker(globalThis, { openNative: () => createEmbeddedWasmNative("scalar") });
```

From the calling module, point the factory to that entrypoint. The original archive buffer stays attached.

```ts
import { readXarWorker } from "@okikio/opfs/archive/xar";

export async function previewXar(archive: Uint8Array): Promise<Uint8Array> {
  const result = await readXarWorker(archive, "hello.txt", 9, 7, {
    createWorker: () => new Worker(new URL("./xar.worker.ts", import.meta.url), { type: "module" }),
  });
  return result.bytes;
}
```

Use `readXarBatchWorker(source, selections, { createWorker, transport, signal })` to read ordered previews from a large
stable source in a dedicated Worker. Install `serveXarBatchWorker` in its entrypoint. Pass an explicit `SubtleCrypto`
for the pure TypeScript decoder or an `openNative` factory returning a private Wasm instance. The portable decoder also
exposes `archive.readBatch` directly using entry IDs.

The caller keeps the `ByteSource` and services one request at a time over a private `MessagePort`. Each request is at
most 64 KiB. The default transfer mode sends an owned copy of each range. The optional `shared` transport reuses one 64
KiB slot with an atomic handoff and needs cross-origin isolation in browsers. Both return independently owned previews.
A source failure rejects with its original reason. Cancellation, timeout or refusal closes both endpoints, retires the
Worker and aborts the signal passed to an in-flight source read. The caller still owns disposal of the source itself.

```ts
import { serveXarBatchWorker } from "@okikio/opfs/archive/xar";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

serveXarBatchWorker(globalThis, { openNative: () => createEmbeddedWasmNative("scalar") });
```

Use `readSharedXarBatchAt(source, ranges, { module, createWorker, transport, signal })` for up to four positional
previews in imported shared Wasm memory. Install `serveSharedXarWorker` in the dedicated Worker entrypoint. The caller
partitions one Wasm arena into separate stacks and TLS regions before starting the lanes. Each lane verifies the TOC and
decodes one selection. The caller coalesces exact header and TOC reads across lanes and keeps the source and its
credentials local.

The imported Wasm memory needs cross-origin isolation. The `transport` option independently controls how Worker lanes
get source ranges. It defaults to transferred buffers and also supports a separate SharedArrayBuffer slot per lane. Each
lane returns its own bytes and receipt. The batch waits for all lanes and publishes them in selection order. A failure
cancels remaining reads, retires the Workers and discards the arena. A retry starts with fresh memory.

For imported shared Wasm memory, install `serveSharedXarWorker(globalThis)` in the entrypoint and pass its Worker
factory and a compiled shared module to `readSharedXar` from `@okikio/opfs/native/shared`. One Worker lane reads the
selection on its own stack. The host publishes input and checks atomic completion before copying the output and receipt.
Both Worker APIs own termination after success, refusal, timeout, or abort. Aborting discards the in-flight result and,
for shared Wasm, drops the arena.

Use `indexXarWorker(archive, options)` with the same portable or private Wasm Worker factory to list entries before
selecting a read. Use `indexSharedXar(archive, options)` with the imported-memory factory. Both return verified TOC
metadata, the absolute heap base, and heap-relative member and attribute extents. Member payloads are left unread. Run
the index and each subsequent selection with a fresh dedicated Worker. The portable backend uses the supplied digest
capability. The shared Wasm backend publishes one bounded index packet and copies its written prefix before decoding the
result.

Use `readSharedXarBatch(archive, ranges, options)` for one to four selections from the same archive. Each range has
`path`, `offset`, and `length` fields. The batch limits combined output to 16 MiB, shares one immutable archive
snapshot, and gives each Worker its own stack, path, output, and receipt. Each lane still opens and verifies its own
index. Results follow the order of `ranges` and are returned only after every selection succeeds. If a member or Worker
fails, the call retires all Workers and rejects the entire batch.

[Fixture production](https://github.com/okikio/opfs/blob/54971ba/tests/fixtures/xar/README.md) retains seven complete
unmodified archives: six produced by native Apple `xar 1.8dev` (stored/zlib with three SHA algorithms), plus a
bsdtar-produced XAR. Python's independent zlib/hashlib checks every TOC/member checksum and compares each decoded file
with authored bytes. Native xar extracts all fixtures and compares exact bytes. Installed bsdtar independently extracts
the SHA-1 fixtures; it refuses Apple SHA-2 archives as unrecognized, and those failed receipts remain recorded. This is
local tool interoperability, not a claim about every XAR implementation or deployed package installer.

The dialect source is Apple's immutable
[`archive.c` revision 3efbc308e3699a4ab8258fd769f5853bae91a2dc](https://github.com/apple-oss-distributions/xar/blob/3efbc308e3699a4ab8258fd769f5853bae91a2dc/xar/lib/archive.c),
SHA256 `aafad8b949b2dc555f141d8c281ec675cea9485bef2bb3ddbaa5415fe0f2c6f2`. Fixtures also preserve native header
receipts; installed Apple binaries are not claimed to be built from that exact source revision. Encrypted XAR, signature
trust, all historical dialects, package-install semantics, restoration and streamed compressed member random access
remain outside this profile.
