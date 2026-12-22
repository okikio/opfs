# Execute the OPFS format and provider catalog

Use this queue when you want to carry an exact format or provider operation from its current implementation to another
runtime. The catalog contains 895 parent records and 136 focused records. A focused profile can reference a parent
without sharing its acceptance evidence. The records include providers, policies, tools and research references. MediaD
owns 31 records. The 59 reference routes remain available for lookup and crosswalks.

The [delivery matrix](targets.tsv) preserves the existing Rust route review and refreshes the first implementation
slices. It records the source and public export where known, the owner, a selected operation or implementation lead, the
first acceptance case and the lane obligations. `mise run check:planning` compares identities, focused links, source
paths, exports and lane values against the retained [research inputs](../research/README.md).

## Find and execute the next check

```sh
mise run catalog:coverage -- --id codec-xz
mise run catalog:coverage -- --lane ts_direct --unmapped --json
mise run catalog:coverage -- --id codec-xz --lane ts_direct --run
mise run catalog:coverage -- --id archive-binhex --lane cargo_scalar --lane wasi_host --run
```

Use repeated IDs or lanes to run a batch. A command shared by several records runs once. Without filters, the report
orders the registered slices first, then the retained delivery waves and focused profiles linked to them. `--unmapped`
shows baseline, host-required and optimization lanes that lack a maintained operation check. That includes lanes with
only component checks. A listed command shows where to collect evidence. Its listing says nothing about the last run.

The runner uses only checked-in commands from [proofs.ts](../../../tools/catalog/proofs.ts). It executes the selected
checks in order and continues past independent failures. It saves logs and a JSON receipt under `.tmp/reports/catalog/`.
The receipt records the revision, whether the worktree was dirty, host and Node version, commands, operation scope, and
passed, failed or blocked results. Keep the actual logs when reporting a qualification. Repeat on each claimed host and
use the packaged artifact when making an installation claim. Silo uses Docker and curl. The browser checks require
installed Playwright browsers and local fixture servers, and the shared-Wasm checks also need the pinned nightly shared
build toolchain.

## Keep the execution modes independent

The matrix has 34 lanes. Direct TypeScript, Workers with transferable buffers, and Workers using `SharedArrayBuffer`
each have their own lane. Cargo scalar, native SIMD, native threads, SIMD plus native threads, C ABI, Node-API and WASI
are separate. Raw Wasm, inline uncompressed bytes and gzip-embedded bytes each have eight combinations of SIMD, Workers
and shared linear-memory threads. The browser combinations with threads and no worker are marked as requiring an
execution agent. Sharing an ordinary buffer between isolated Wasm instances does not exercise shared Wasm linear memory.

The direct TypeScript checks use a restricted Node process with Wasm, Worker, shared memory, Atomics and host
compression globals absent. Node permissions deny addon loading, FFI, child processes, Workers, network and writes. The
test harness reads local inputs; the library runs on its portable source path. Record the actual browser or restricted
deployment separately when claiming support there. Providers still need an authorized transport on any host expected to
talk to a real endpoint.

A maintainer can start a slice by identifying the exact operation and its independent oracle. Qualify the direct
TypeScript path as a baseline, then prove the Cargo operation against the same bytes, receipts and failures. Add foreign
bindings and Wasm packaging only after the portable Rust operation works. Track feature combinations individually.
Before marking a feature usable on a host, check allocation bounds, ownership, corrupt input, cancellation or cleanup
where relevant. Measure acceleration with a separate benchmark. Format readers should keep parser effects separate from
host I/O. Provider implementations should preserve the caller's authority and the distinction between a request accepted
and a write confirmed.

## Current slices

| Slice                                                              | Executable evidence                                                                                                | Remaining work                                                                                                                        |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| XZ indexed LZMA2                                                   | Restricted TypeScript, Cargo feature variants, Node-API, C ABI, WASI, private and shared Wasm Workers              | Extended filter chains and concatenated streams need separate profiles.                                                               |
| S3 ranges and known-size multipart                                 | Cargo and JS host adapters verify exact range and upload bytes, plus lost completion reconciliation on Silo        | Amazon S3 and other compatible endpoints still need their own provider qualifications.                                                |
| BinHex 4.0                                                         | Restricted TypeScript, buffered and sequential Cargo/WASI reads, buffered native and private/shared Wasm bindings. | Sequential foreign delivery, native optimization and hosted x86-64 evidence remain open.                                              |
| LZ4, BZip2, LZMA-Alone, Snappy, lzip, TAR, CAB, RAR5, 7z and QCOW2 | The first restricted TypeScript suites exercise their selected profiles                                            | Use the exact profile's next acceptance case to drive Cargo and foreign delivery. Existing leaf kernels are not whole-format readers. |
| XAR                                                                | TypeScript, Cargo and WASI index and read. C ABI, Node-API, Wasm and dedicated Workers read named members.         | Qualify foreign index access and parallel reads in shared Wasm memory.                                                                |
| CPIO, ARJ, LHA, ISO9660, UDF, WIM and numeric/dataset formats      | Restricted TypeScript has scoped checks for each registered profile.                                               | Follow the mapped operation and oracle for each Cargo port.                                                                           |

Cargo and WASI now decode the selected single-member BZip2 profile through bounded input and output spans. The reader
publishes plaintext after block CRC verification and checks the combined CRC, zero padding and physical EOF before
successful completion. C ABI, Node-API and private and shared Wasm expose the same whole-member cursor. Dedicated
Workers exercise private Wasm with transfer and ordinary shared buffers and exercise imported Wasm linear memory
separately. Huffman prefixes and repeated-byte CRC updates use bounded lookup tables on scalar and Wasm builds. Native
and Wasm SIMD accelerate short move-to-front ranks. Cargo, C ABI and Node-API can invert, verify and replay independent
blocks on bounded native threads while one cursor parses the member. Before dispatch, 52 times the transformed length
bounds expansion. The reader reserves work against the remaining limits and drains earlier blocks when the reservation
would leave too little for the next parser step. The decoder commits the block CRCs and actual work in wire order, then
admits the exact output span before replay. Malformed earlier blocks retain priority over later failures. The portable
stream can move inverse BWT and CRC to a bounded pool of dedicated Workers using transfer or ordinary shared buffers.
Replies commit in wire order, and tight budgets keep one block in flight. The pool can verify blocks in private scalar
and SIMD Wasm through raw and embedded delivery. Workers in imported shared Wasm memory link the caller's table in place
and use separate stacks and receipts. Both memory models commit verification and replay in wire order.

The BZip2 writer emits a single BZh1 member in restricted TypeScript, bounded by 64 KiB source blocks and the caller's
work and output limits. Libbzip2 and 7-Zip verify its complete output for empty, binary, random multiblock, and
high-expansion run inputs. Cargo and scalar and SIMD WASI produce the same wire bytes and work totals through bounded
input and output spans. The reciprocal check sends freshly emitted Rust packets to both native consumers. The C ABI
exposes bounded writer spans with caller-owned output and receipts. The public TypeScript encoder can use Node-API or
opt-in FFI bindings, with byte and work parity and checked disposal. Private scalar and SIMD Wasm deliver the same
writer through file, raw embedded and gzip embedded loaders. A bounded portable Worker pool prepares blocks over
transfer or ordinary shared input, even when replies arrive out of order. Tight grants reduce concurrency. The pool also
runs scalar and SIMD block preparation in private Wasm over either transport. Imported shared Wasm writer Workers
prepare blocks in a single arena with separate stacks, input and output regions and commit in source order. Cargo can
also write complete buffered members with up to four native threads, verified against the portable bytes and work totals
and independent bzip2 and 7-Zip decoders. C ABI, TypeScript FFI, and Node-API expose the same buffered threaded writer.
Cargo also streams a bounded threaded batch over fragmented input and output, with exact receipts and reciprocal decoder
checks. C ABI, FFI, and Node-API also expose the incremental threaded cursor and its peak-lane receipt. Native SSE2 and
NEON and Wasm SIMD find the first active move-to-front rank with the same wire bytes and work charges.

The gzip reader also works without a host decompression stream. Its restricted TypeScript proof covers a single member
with optional headers and checks CRC32 and ISIZE at EOF. The ar proof uses an independently produced package with a
nested `control.tar.gz`. Concatenated gzip has separate evidence for restricted TypeScript, Cargo, WASI, C ABI,
Node-API, and raw, inline and gzip-embedded Wasm. The browser matrix includes the portable reader, transferred and
shared JavaScript input, and imported shared Wasm memory with separate Worker states. Other concatenated-member profiles
remain open.

The LZ4 sequence proof concatenates independent liblz4 members, discards all sixteen skippable tags and checks the
complete output under aggregate work limits. It covers restricted TypeScript, Cargo spans, WASI and TypeScript-managed
transfer or shared-buffer Workers, including scalar and SIMD Wasm block kernels in both private instances and one shared
linear memory. The shared Wasm proof checks arena reuse, a larger later block, a corrupt later footer and cancellation
while a later block is pending. C ABI, Node-API and raw, inline and gzip-embedded private Wasm also execute the Rust
sequence reader with governed spans, transactional receipts, aggregate work and close-on-cancellation.

The TypeScript LZ4 parser can resolve an external dictionary after the descriptor checksum. Native liblz4 fixtures cover
independent, linked and untagged presets. Independent compressed blocks use those presets with TypeScript or private
Wasm Workers, and with shared Wasm linear-memory lanes. Shared-lane sequence tests switch from tagged input to
dictionary-free input and back. Cargo and WASI resolve presets directly in Rust frame and sequence states under split
spans and exact admission. Scoped native threads share a borrowed preset for independent blocks and reuse the sequential
reader for linked frames. Governed C ABI, Node-API and private raw or embedded Wasm frame and sequence bindings also
pause for the host's dictionary lookup. The dedicated shared Wasm Worker serves the same whole-frame and sequence
operations. Browser checks verify serialized dictionary transfer, output admission and termination during a preset
request. The portable TypeScript writer, transfer and shared-buffer Workers, Cargo, WASI and native threaded Rust
writers now encode independent blocks with the same preset. Liblz4 verifies tagged, zero-ID and out-of-band outputs. C
ABI, Node-API and private Wasm also accept independent preset frames. Private Wasm Workers cache one preset per lane,
and shared Wasm Workers read a single immutable copy across the arena for independent blocks. Linked writers use ordered
plaintext windows in portable TypeScript, Cargo, WASI, C ABI, Node-API and the private and shared Wasm Worker paths.
Liblz4 reads their portable wire format after a stored predecessor and with an initial preset. The buffered C ABI and
Node-API writers accept tagged and out-of-band presets for either block mode. The single legacy frame reader and writer
interoperate with liblz4 in portable TypeScript. The legacy reader also uses C ABI, Node-API and private Wasm block
kernels. Cargo owns incremental legacy framing with borrowed or allocated buffers, and complete buffers use scoped
native threads. Scalar and SIMD WASI exercise the same incremental codec. C ABI, Node-API and private Wasm expose
incremental whole-frame legacy sessions. C ABI and Node-API also read and write complete legacy buffers on native
threads. Legacy dedicated Workers read and write with transfer or ordinary shared buffers using TypeScript or private
scalar and SIMD Wasm. Imported shared Wasm memory supports legacy block reader and writer pools and a single Worker that
owns the entire Rust reader. Legacy sequence admission works in portable TypeScript, transfer and ordinary shared-buffer
Workers, imported shared Wasm lanes, Cargo and scalar and SIMD WASI. Whole-sequence C ABI, Node-API and private and
shared Wasm sessions admit the same legacy members under an explicit opt-in and count their completed frames separately.

The first LZ4 writer produces interoperable modern frames with independent compressed or stored blocks, optional block
and content checksums, and optional declared size. The portable TypeScript proof checks budgeted streaming and compares
output with liblz4. The Rust writer reproduces the same fixtures through caller-owned scratch, allocation-backed
scratch, native SIMD match extension and scalar or SIMD WASI. C ABI, Node-API and raw, inline and gzip-embedded private
Wasm expose the same Rust writer with validated span receipts. The TypeScript writer also runs independent blocks in
ordered dedicated Workers with transferable buffers or ordinary shared buffers. TypeScript or private scalar and SIMD
Wasm matchers run in these Workers. Raw, inline and gzip-embedded private Wasm support both transports. The caller owns
frame order, checksums and aggregate admission. The shared Wasm writer runs independent blocks in one imported linear
memory with disjoint Worker spans and match tables. Raw, inline and gzip-embedded scalar and SIMD artifacts all use that
path. Cargo now writes buffered frames with bounded native threads, with or without SIMD. The writer reuses the
descriptor and packet builders and charges encoded bytes in order. The C ABI and Node-API expose the same buffered
threaded writer and publish receipts only on completion. Cargo also writes native incremental batches through bounded
input and output spans, with each step joining its scoped workers. The C ABI and Node-API expose that incremental
threaded state with transactional steps. Other frame profiles remain open.

Restricted WARC reads index exact gzip member boundaries in one pass. The WACZ check finds one target in a ZipNum block,
reads the complete compressed index, and opens the referenced capture. The package uses DEFLATED manifest and lookup
entries and STORED WARC and gzip index data. A separate ZIP proof covers method-8 reads, exact prefix budgets and the
existing encrypted read profiles. Cargo and foreign bindings remain open for these paths.

Restricted TypeScript writes raw DEFLATE, zlib and gzip using fixed matches or stored blocks, including gzip TAR, ZIP
method 8, WARC gzip and WACZ ZipNum. The encode proof passes output to zlib and checks block boundaries, byte limits and
cancellation. Chromium, Firefox and WebKit exercise transfers and shared buffers. Cargo and WASI write the same bytes as
the TypeScript stored profile with either a buffered output or caller-owned spans. Both languages compare exact output
with the independent Python fixture digests. C ABI, Node-API, and raw and embedded Wasm bind both the buffered and
incremental stored writers, with concurrent shared-memory proof in browsers. Cargo, WASI and the foreign backends also
write fixed matches with the same bytes as TypeScript. Fixed match search uses portable integer words or vectors on
Cargo SSE2, Cargo NEON and Wasm SIMD. The native proof checks every mismatch position in unaligned spans and compares
full wire output with independent zlib fixtures.

Raw DEFLATE, zlib and gzip have a caller-window Rust decoder with Cargo and WASI evidence. The C ABI, Node-API, and raw
and embedded Wasm cover both buffered and streaming operation. Chromium, Firefox and WebKit exercise transfers, shared
buffers with private Wasm, and concurrent calls using shared linear memory. The Rust match copier uses bounded bulk
copies. The Cargo proof compares output and history state with a bytewise oracle across ring wrap and partial matches.
The DEFLATE decoder uses the same code in both Wasm artifacts. Cargo's native `threads` feature also writes one fixed
stream from parallel block batches and preserves the sequential output and budgets. The Node-API addon and the opt-in C
ABI binding expose the same buffered operation. Browser TypeScript can also encode one buffered stream from ordered
Worker batches using transferred input or a shared snapshot. The portable API can run the same operation in the caller
when Workers are unavailable. The browser Worker can also prepare batches in private scalar or SIMD Wasm from raw,
base64 or gzip-embedded artifacts. One fixed stream can also use those delivery forms with imported shared linear memory
and isolated per-lane outputs. The TypeScript stream API also runs incremental encoding with one reusable input wave
across those Worker configurations. The buffered Cargo, C ABI, and Node-API parallel write is a separate operation.
Incremental native parallel encoding and decoder-specific SIMD remain open.

The zlib reader accepts caller-supplied preset dictionaries. Independent streams exercise 512-byte and 32 KiB windows
and an identifier computed over a dictionary larger than either window. The TypeScript, Cargo, WASI, C ABI, Node-API and
private Wasm readers share those fixtures. Browser Workers exercise both JavaScript buffer transports and the
shared-linear-memory ABI fixture. The bounded fixed writer uses the same dictionary in its first logical block.
TypeScript, Cargo, WASI, C ABI, Node-API, raw and embedded Wasm produce the same independent-decoder-verified bytes. The
single-stream writer also supports native threads and JavaScript Workers with transferable input, shared JavaScript
buffers, or one shared Wasm memory. Only the first block uses the dictionary suffix, so later blocks remain independent.
The public shared-memory reader uses one trusted dedicated Worker and one decoder per stream. Raw, inline, and
gzip-embedded scalar and SIMD modules exercise preset zlib, ordinary zlib, raw DEFLATE, and single and concatenated
gzip. Input advances under pull-driven backpressure, and the Worker retires on verified EOF, decoder error,
cancellation, or reply timeout. Independent streams can use independent arenas.

The LZ4 frame reader also has a standalone bounded Rust implementation. It validates a complete modern frame over split
spans and uses the existing block parser and checksum kernels. Cargo and WASI share native LZ4 CLI fixtures with the C
ABI, Node-API and private Wasm adapters. Browser fixtures qualify transfer, shared JavaScript buffers, and separate
frame states in one shared Wasm arena. Additional LZ4 framing profiles remain open.

The low-level LZ4 reader can pause between measuring a block and expanding it so a caller can debit an aggregate
decoded-byte budget. Cargo tests cover withheld, refused, and zero-byte grants. The C ABI, Node-API, and private raw and
embedded scalar and SIMD Wasm tests check the exact grants and decoded bytes against the linked fixture. The public
stream uses the same receipt with an injected native backend or a dedicated shared Wasm Worker. Tests check that
aggregate refusal sends no grant and that success, cancellation, and errors release the Worker and source.

The parallel independent-block stream uses up to four bounded slots with transferred buffers. Tests force a later Worker
reply to arrive first and verify plaintext and the final checksum in frame order. The Worker implementations exercise
pure TypeScript and private scalar and SIMD Wasm, in raw, inline and gzip deliveries. Linked frames keep the sequential
path because their history belongs to the preceding plaintext.

The same public parallel stream can use ordinary JavaScript shared buffers. The portable Worker writes directly into its
slot. Private raw, inline and gzip Wasm variants decode in their own memory and publish the result into the ordinary
shared span. Tests retain earlier output across slot reuse and verify frame order, completion publication, budget
refusal, and Worker retirement. Browser checks also verify refusal before acquiring a Worker outside isolation.

On the 16 MiB repeated-pattern fixture, two fresh Node Workers on an Apple M1 Pro averaged 92.79 ms with TypeScript and
78.78 ms with private scalar Wasm using transfers. Ordinary shared buffers averaged 95.74 and 84.08 ms respectively. The
Mitata measurements include Worker startup, output ownership, and checksum verification. Transfers remain the default.

The shared parallel reader places disjoint lanes in one Wasm linear memory and runs the stateless Rust block decoder on
each. Browser tests cover scalar and SIMD with raw, inline and gzip delivery, growth before lane publication, and
out-of-order replies. The same stream owns admission, checksum order, and disposal for both the transfer and shared
memory transports.

Cargo and the C ABI and Node-API bindings also decode independent blocks with up to four scoped native threads. The Rust
reader admits batches of at most sixteen blocks, assigns disjoint destination spans, joins the native workers, and
checks the accumulated plaintext and physical EOF. The managed adapters return only verified output. Tests include mixed
compressed and stored blocks spanning several batches, zero-length blocks, corrupt footers, short destinations, and
unsupported host buffers. WASI and the browser artifacts keep their existing scalar and Worker execution paths.

The same 16 MiB independent fixture averaged 4.90, 4.54, and 4.88 ms through the C ABI at one, two, and four workers on
Apple M1 Pro with Node 26.13.1. Node-API averaged 7.05, 6.94, and 6.80 ms. These measurements include the managed output
allocation and all thread joins. The fixture showed limited scaling across worker counts.

For a 16 MiB frame of sixteen independent 1 MiB blocks with repeated 257-byte patterns, a Mitata run on the same host
measured 5.79 ms through private Wasm, 66.40 ms through one shared frame Worker, and 65.35, 65.49, and 70.11 ms through
the shared block pool at one, two, and four Workers. The modules were compiled before sampling. The timings include
Worker and arena startup for each stream and leave steady-state parallel throughput open.

A separate Mitata run drained the 194,586-byte independent fixture on Apple M1 Pro with Node 26.13.1. The portable
reader averaged 0.56 ms and the local scalar Wasm reader averaged 0.25 ms with an already loaded module. One, two, and
three transfer Workers averaged 54.72, 60.12, and 62.82 ms, including fresh Worker and embedded Wasm startup for each
decode. This small fixture measures full-call cost and leaves the throughput crossover size open.

The local stream benchmark uses the same independent fixtures as correctness tests and drains the returned chunks. On an
Apple M1 Pro with Node 26.13.1, the 130 KiB linked fixture averaged 308 microseconds with the pure TypeScript path and
119 microseconds through the private scalar Wasm stream. The long-overlap fixture averaged 2.39 ms and 1.91 ms
respectively. These warm-process measurements exclude Worker startup.

Work through the remaining applicable records in dependency order. Reuse a protocol or codec when its case truly
matches, and keep any stricter profile as an independent receipt. MediaD keeps rendering, audio and video work. For
encrypted profiles, use established implementations and verify format interoperability with caller-provided keys.
