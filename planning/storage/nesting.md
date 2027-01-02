# Read and write nested storage formats

An application should be able to open an object, follow an explicit chain of formats and member names, replace a file
inside that chain, and reopen the result through the same path. Start with an S3 object containing 7z and a gzip member.
The same traversal must support an archive inside gzip, an archive inside a Cryptomator content object, and a
Cryptomator vault stored inside a writable archive.

Support any finite, caller-selected sequence of layers. Each execution has finite work and resource budgets. No
implementation should assume that it only needs to open the outer object and one archive. Work should grow with the
admitted layers and the bytes those layers need to inspect or rewrite.

## What works today

| Boundary    | Existing capability                                                                                                                                     | Missing for a nested write                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| S3          | [Revision-bound reads](../../src/source.ts) and [conditional object replacement](../../src/backend/s3/client.ts).                                       | A composition operation that captures the read and write revision together, publishes the finished outer artifact, and returns its receipt.                                                                              |
| 7z          | [Reads supported COPY and bounded LZMA profiles](../../src/archive/seven/mod.ts) and [creates bounded COPY archives](../../src/archive/seven/write.ts). | A metadata-preserving edit planner and writable mount.                                                                                                                                                                   |
| gzip        | [Portable TypeScript encoding and decoding](../../src/codec/native.ts), including stream completion and footer checks.                                  | A bounded staging and seek policy when the next layer needs a random-access source, plus defined rewrite rules for concatenated input.                                                                                   |
| Cryptomator | [Authenticated selected reads](../../docs/crypto/cryptomator.md) through an explicitly opened vault profile.                                            | Format-compatible encryption of replacement contents, then filename and directory changes through a vault-aware writer. Existing-vault updates and multi-entry vault operations need different publication capabilities. |
| ZIP and TAR | [ZIP32 and ZIP64 STORED/DEFLATE creation](../../docs/archive/zip/write.md) and [ustar/PAX streaming creation](../../docs/archive/tar.md).               | Every writable profile must state which extensions it can preserve across an edit. The ability to create an archive does not establish lossless editing of all archives its reader can open.                             |

The selected-file mount now publishes conditional replacements against disposable Silo. The tests cover two nested COPY
archives and a gzip member, as well as a resolved Cryptomator content object inside 7z. Independent 7-Zip verifies
preserved archive metadata, and an independent AES-GCM implementation reads the new encrypted contents. Plain-header
archives can retain independent LZMA streams while the replacement uses COPY. Persistent staging, structural edits,
re-encoding compressed members, solid archives, and multipart composition remain open.

## Follow the file down and publish the change back up

The caller selects the stack and member identities explicitly. A layer may expose a single stream, a byte range source,
or a named directory. For example, an S3 object is a byte source, 7z exposes named members, and gzip exposes an
uncompressed byte stream. Record the selected member identity and the parent revision as part of read admission. Path
strings in separate layer selectors let the filesystem validate a name within its own namespace.

For an edit such as replacing the decoded content of `notes.txt.gz` inside `backups/bundle.7z`:

1. Snapshot the S3 revision. Read or inspect the layers on demand. Use the same snapshot for bytes copied out of the old
   container while rebuilding it.
2. Check the edit operation and writer capability of every layer before consuming the replacement producer. Refuse edits
   when a writer cannot preserve the container's untouched members or required metadata. Keep add, replace, remove,
   rename and directory creation as distinct capabilities.
3. Stage the replacement. Encode gzip and finish its footer. Rebuild the 7z parent with that complete gzip member.
   Repeat for each remaining parent. The owning layer validates its output and hands a byte source or owned stream back
   to the parent. The storage adapter owns the final publication.
4. Publish the complete outer object using the revision condition captured at open. Report success from the matching
   provider receipt. A rejected precondition leaves the committed object intact. Reopen against the new revision and
   explicitly replay or reconcile the edit.
5. On failure before publication, retire producers, readers, key handles, temporary files and staged bytes. If a
   response was lost after dispatch, report an unknown publication effect. Reconcile against a verifiable intended
   artifact identity before replaying. An ordinary HEAD result alone cannot attribute a concurrent writer's commit.

A format may copy unchanged encoded ranges or rewrite only affected chunks when that profile allows it. A sequential
gzip stream usually needs decoding into bounded temporary storage when a child requires seeks. A solid archive may
require recompression of the affected packed group. Budget decoded bytes as well as input, staged and written bytes.
Layer-level integrity claims remain scoped to the bytes verified by that layer. A reader that only checks a prefix does
not prove a complete compressed member safe to republish.

Drive traversal and rebuild with an explicit stack. Enforce cumulative depth, request count, expanded bytes, CPU work,
and temporary storage across the entire operation. The caller can raise the depth allowance without changing the format
composition API. Guard actual back-edges, for example a resolver that points back to a previously opened provider
object. Identical content nested as distinct members is valid. Schema and provider adapters should report whether they
can fulfill a requested read or write before promising a filesystem operation.

## Cryptomator content and vault operations

Represent a Cryptomator vault as a directory and a Cryptomator content file as one authenticated byte layer. Updating an
existing vault file may replace one encrypted content object while keeping the same name and directory identity. Use the
format's established cryptographic operations and interoperable key handling. Publish freshly encoded authenticated
content only after the writer completes. Keep staging plaintext within the caller's permitted storage boundary and
retire it on cancellation and failure.

Adding, moving, renaming or deleting a vault entry can touch several provider objects. A single conditional S3 PUT only
covers its target object. If the complete vault is inside one outer archive, rebuild and publish that archive as one
conditioned replacement. For a conventional vault spread over independent S3 keys, qualify the actual provider operation
and recovery behavior before advertising it. A versioned manifest can publish an OPFS-managed snapshot through one
pointer update, but that representation has a separate compatibility profile from an ordinary Cryptomator vault browsed
directly by upstream clients.

## Implementation order and proof

1. **7z COPY writer.** Put the maintained writer beside the reader under `src/archive/seven/`. Start with one supported
   unencrypted, non-solid profile. Verify empty files, Unicode names, stable entry order, checked integer boundaries,
   untouched metadata for admitted edits, writer budget refusal, and truncation. Read OPFS outputs with independent
   7-Zip. Open independent outputs with OPFS. Keep the portable path available on restricted hosts.
2. **First writable mounted stack.** Wrap existing `ByteSource`, stream and object revision contracts. Write an inner
   gzip member in 7z and reopen through S3. Exercise single PUT and multipart completion against a disposable compatible
   service. Race two edits, inject lost acknowledgements, test cancellation with stage cleanup, and compare untouched
   members against independent source fixtures. Add an outer gzip around the 7z to exercise both orderings.
3. **Recursive composition and other archives.** Add the ZIP32 STORED and uncompressed TAR write profiles. Exercise a
   stack substantially deeper than the initial flow, then test depth and expansion refusal, independent budgets, and
   actual cycles. Use the same composition code for all combinations. Keep read/write capability declarations per
   profile in the existing catalog crosswalk. Grow 7z profiles independently for LZMA/LZMA2 and solid groups when the
   writer preserves the format semantics and can prove the cost of rebuilding.
4. **Cryptomator content, then vault edits.** Qualify replacement of an existing encrypted content object through the
   established vault profile using independent upstream read/write fixtures. Test vault directory mutations separately
   on each supported publication contract. Cover interrupted updates, stale revisions, unchanged siblings and recovery
   after a lost acknowledgement.
5. **Runtime and performance parity.** Qualify the pure TypeScript path first. Share operation and fixture definitions
   across applicable transferable and shared Workers, Cargo, native scalar/SIMD and threads, FFI, Node-API, WASI, raw
   and embedded Wasm, Wasm SIMD, Wasm Workers, and shared-memory Wasm threads. Run native parity on ARM and x86. Keep
   interoperability and fault checks in tests. After those pass, benchmark remote requests, bytes copied versus
   re-encoded, temporary storage, peak memory, and end-to-end latency. Measure hot loops separately and compare like
   verification guarantees.
