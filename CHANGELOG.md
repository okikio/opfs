# Changelog

## 0.2.0-beta.1 — 2027-01-02

### Minor changes

- [02c778f6](https://github.com/okikio/opfs/commit/02c778f68559475858636fb092b7842090fe4c16) ### Read `.warc.gz`, write
  WARC files, and read, verify and write WACZ packages

  `openWarc()` now reads `.warc.gz` files with one record per gzip member, the layout most crawlers write. Before, it
  refused any gzip input. Every entry now has `offset` and `length`, the record's position in the file, which is what a
  CDXJ index stores:

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openWarc } from "@okikio/opfs/archive/warc";

  const archive = await openWarc(createBlobSource(file), { maxDecodedBytes: 512 * 1024 * 1024 });
  console.log(archive.compression); // "gzip"
  for (const entry of archive.entries) console.log(entry.type, entry.offset, entry.length);
  ```

  Gzip does not record a member's length, so the reader finds each boundary with the host's `DecompressionStream`, which
  rejects truncated members and trailing bytes. Opening a `.warc.gz` decodes every member once; reading a record decodes
  only its member. Set `maxDecodedBytes` to at least the uncompressed size.

  `archive/warc/write` adds `createWarcStream()`, which writes WARC 1.1 records, plain or one gzip member per record:

  ```ts
  import { createWarcStream } from "@okikio/opfs/archive/warc/write";

  const stream = createWarcStream([{
    type: "resource",
    targetUri: "https://example.com/notes.txt",
    contentType: "text/plain",
    block: new TextEncoder().encode("hello"),
  }], { compression: "gzip", onRecord: (record) => console.log(record.offset, record.length) });
  ```

  It fills in `WARC-Record-ID`, `WARC-Date`, `Content-Length` and a `sha256:` `WARC-Block-Digest`, and refuses values
  with CR or LF so a URL cannot add header lines.

  New `archive/wacz` and `archive/wacz/write` entry points read and write WACZ 1.1.1 files:

  ```ts
  import { openWacz } from "@okikio/opfs/archive/wacz";

  const wacz = await openWacz(source);
  const hit = (await wacz.readIndex()).find((record) => record.url === "https://example.com/")!;
  const warc = await wacz.openWarc(hit.filename); // reads only this WARC's range of the ZIP
  const report = await wacz.verify(); // { valid, errors, missing, checked }
  ```

  `createWaczStream({ warcs, index, pages })` writes the ZIP with STORED WARC files and a `datapackage.json` that lists
  every file's size and SHA-256, computed while streaming. `createCdxj()`, `parseCdxj()` and `surt()` format and read
  CDXJ index lines.

  Breaking: the "gzip is unsupported" error is gone. A truncated or corrupt gzip input now fails with `invalid-archive`,
  and one gzip member that holds several records fails with `unsupported-profile`. WACZ signing and signature checks are
  not included.
- [68e91421](https://github.com/okikio/opfs/commit/68e914213cb31e46c3596f6a04893f342fa31bb3) Read selected byte ranges
  from a native Tencent Cloud COS object through `@okikio/opfs/cos`.

  Supply the virtual-hosted object URL, a Fetch transport, and a signer. The signer receives the final range and
  `If-Match` headers. Include `versionId` in the URL to require that version in both the metadata and range responses.
- [81fa8bf3](https://github.com/okikio/opfs/commit/81fa8bf395aa36c0c5c7e8d34adf126a3f72cc89) Rename three public
  functions so each reads clearly where it is called, and move five lower-level helpers from their main entry points to
  new advanced entry points. Behavior does not change. This is a breaking change for code that imports the old names or
  paths; the package is still 0.x, so it ships as a minor release with no aliases.

  | Subpath                        | Before             | After            | How it is called                                           |
  | ------------------------------ | ------------------ | ---------------- | ---------------------------------------------------------- |
  | `@okikio/opfs/source`          | `sourceRange`      | `assertExtent`   | First statement of a `read(offset, length)` implementation |
  | `@okikio/opfs/content/arweave` | `arweaveId`        | `parseArweaveId` | On any ID that will become part of a gateway URL           |
  | `@okikio/opfs/content/lfs`     | `lfsPointerObject` | `toLfsObject`    | Between `decodeLfsPointer()` and the `LfsClient` request   |

  `assertExtent` uses the source module's own word for a byte span. The old name collided with the HTTP `Range` helpers
  that provider clients use next to it. `parseArweaveId` validates external input and returns it, and `toLfsObject`
  returns an `LfsObjectType`; both keep their domain word because consumers import them directly.

  ```ts
  // Before
  import { type ByteSource, sourceRange } from "@okikio/opfs/source";
  // After
  import { assertExtent, type ByteSource } from "@okikio/opfs/source";

  export function createBufferSource(input: Uint8Array, identity: string): ByteSource {
    const snapshot = new Uint8Array(input);
    return {
      size: snapshot.length,
      identity,
      stability: "immutable",
      async read(offset, length, { signal } = {}) {
        signal?.throwIfAborted();
        assertExtent(snapshot.length, offset, length); // was sourceRange(...)
        return snapshot.slice(offset, offset + length);
      },
    };
  }
  ```

  ```ts
  // Before
  import { decodeLfsPointer, lfsPointerObject } from "@okikio/opfs/content/lfs";
  const request = lfsPointerObject(decodeLfsPointer(bytes));

  // After
  import { decodeLfsPointer, toLfsObject } from "@okikio/opfs/content/lfs";
  const request = toLfsObject(decodeLfsPointer(bytes));
  ```

  These helpers moved off their main entry points. Each is still public, at an advanced entry point under the same
  owner; the `_` marks a mechanism most consumers never need. `docs/design.md` describes the convention.

  | Before                                                 | After                                                              |
  | ------------------------------------------------------ | ------------------------------------------------------------------ |
  | `tarPadding` from `@okikio/opfs/archive/tar`           | `padding` from `@okikio/opfs/archive/tar/_block`                   |
  | `writeBytes` from `@okikio/opfs/driver/indexeddb`      | `applyWrite` from `@okikio/opfs/driver/_image`                     |
  | `upgradeDatabase` from `@okikio/opfs/driver/indexeddb` | `upgradeDatabase` from `@okikio/opfs/driver/indexeddb/_store`      |
  | `result` from `@okikio/opfs/driver/indexeddb`          | `waitForRequest` from `@okikio/opfs/driver/indexeddb/_transaction` |
  | `committed` from `@okikio/opfs/driver/indexeddb`       | `committed` from `@okikio/opfs/driver/indexeddb/_transaction`      |

  `applyWrite` replaces three identical copies of the same whole-file write rule (in the object adapter, the record
  adapter and the IndexedDB driver), so custom drivers that store a file as one value can apply exactly the same
  `replace`, `append` and `update` semantics. `_transaction` also publishes the `Transaction` owner the IndexedDB driver
  uses for every read and write.

  ```ts
  // Before
  import { committed, result } from "@okikio/opfs/driver/indexeddb";
  // After
  import { committed, waitForRequest } from "@okikio/opfs/driver/indexeddb/_transaction";

  const value = await waitForRequest(store.get(path));
  await committed(transaction);
  ```

  A type checker reports every old import as a missing export.
- [ce0b5356](https://github.com/okikio/opfs/commit/ce0b5356f73b8d39efb1a66048c48492c591e0b6) Rename entry points, types
  and functions so each name says what it is. The package is at 0.x, so the old names are removed, not kept as aliases.
  Update your imports with the tables below.

  ```ts
  import { compressStream } from "@okikio/opfs/codec/native";
  import { createCompressedTar } from "@okikio/opfs/archive/tar/compress";
  import type { FileSystem } from "@okikio/opfs";

  const tar = createCompressedTar([{ name: "a.txt", size: 1, body: new Blob(["A"]).stream() }], "gzip");
  const gzip = compressStream(new Blob(["hello"]).stream(), "gzip");
  const check = (fs: FileSystem) => fs.readFile("/a.txt");
  ```

  **Entry points.**

  | Old                                                               | New                                                        |
  | ----------------------------------------------------------------- | ---------------------------------------------------------- |
  | `./archive/bzip`, `./archive/lz4`, `./archive/lzma`               | `./codec/bzip`, `./codec/lz4`, `./codec/lzma`              |
  | `./archive/compress` (native codecs)                              | `./codec/native`                                           |
  | `./archive/compress` (`createCompressedTar`, `scanCompressedTar`) | `./archive/tar/compress`                                   |
  | `./archive/_deflate`, `_lzx`, `_mszip`, `_xpress`                 | `./codec/_deflate`, `_lzx`, `_mszip`, `_xpress`            |
  | `./archive/_error`, `_budget`, `_field`                           | `./format/_error`, `_budget`, `_field`                     |
  | `./request`                                                       | `./client/request`                                         |
  | `./_body`, `./_json`, `./_range`, `./_response`, `./_sigv4`       | `./client/_body`, `_json`, `_range`, `_response`, `_sigv4` |
  | `./_publication`                                                  | `./client/_etag`                                           |
  | `./_handle`, `./_lock`, `./_sync`, `./_writable`                  | `./filesystem/_handle`, `_lock`, `_sync`, `_writable`      |
  | `./_abort`, `./_check`                                            | `./_cancellation`, `./_integer`                            |
  | `./content/_murmur`                                               | `./content/unixfs/_murmur`                                 |
  | `./crypto/age-node`                                               | `./crypto/age/node`                                        |

  New type entries: `./types`, `./archive/seven/types`, `./azure/types`, `./box/types`, `./driver/deno-kv/types`,
  `./gcs/types`, `./glacier/types`, `./netlify/types`, `./s3/types`, `./dataset/orc/types` and
  `./dataset/parquet/types`.

  **Behavior interfaces use the plain noun.** A schema-derived data type still ends in `Type`. An interface with methods
  does not: `AdapterType` is `Adapter`, `FileSystemType` is `FileSystem`, `ByteSourceType` is `ByteSource`, `DriverType`
  is `Driver`, `FileDriverType` is `FileDriver`, `ObjectBackendType` is `ObjectBackend`, `RecordBackendType` is
  `RecordBackend`, `S3ClientType` is `S3Client`, `ZipArchiveType` is `ZipArchive`, `KeyValueBridgeType` is
  `KeyValueBridge`, and the same for the other 130 behavior interfaces. `FileDriverWritableFileType` and
  `FileDriverSyncFileType` are `DriverWritableFile` and `DriverSyncFile`. `FileHandleType`, `DirectoryHandleType` and
  `HandleType` keep their names beside the `FileHandle` and `DirectoryHandle` classes.

  **Shared reader parts.** `ArchiveError` is `FormatError`, `ArchiveBudget` is `FormatBudget`, `ArchiveLedger` is
  `FormatLedger`, `createArchiveLedger` is `createFormatLedger`, and `ArchiveLimitsType`, `ArchiveWorkType` and
  `ArchiveErrorCodeType` are `FormatLimitsType`, `FormatWorkType` and `FormatErrorCodeType`.

  **Functions.**

  | Old                                                                    | New                                                              |
  | ---------------------------------------------------------------------- | ---------------------------------------------------------------- |
  | `getSurt`                                                              | `surt`                                                           |
  | `createWarcSegments`                                                   | `createSegments`                                                 |
  | `wacz.getRecords(url)`                                                 | `wacz.findRecords(url)`                                          |
  | `getSupport`                                                           | `resolveSupport`                                                 |
  | `toInteger`                                                            | `checkInteger`                                                   |
  | `map` (`./_pool`)                                                      | `pooledMap`                                                      |
  | `getRequestPolicy`                                                     | `parseRequestPolicy`                                             |
  | `AbortByteSource`, `AsyncIterableByteSource`, `MaterializedByteSource` | `AbortStreamSource`, `IterableStreamSource`, `BytesStreamSource` |
  | `ManagedSyncFile`, `ManagedWritableFile`                               | `LockedSyncFile`, `LockedWritableFile`                           |
  | `KeyValueBridgeImpl`, `UnstorageBridgeImpl`                            | `FileSystemKeyValue`, `FileSystemStorage`                        |
  | `getSharedKeyAuthorization`, `getBearerToken`                          | `signSharedKey`, `resolveToken`                                  |
  | `hex` (`./client/_sigv4`)                                              | `hex` (`./_bytes`)                                               |
- [8e02107f](https://github.com/okikio/opfs/commit/8e02107f524ae9c175cdce45cf0b16ac09406156) Preview selected
  Cryptomator content without decrypting unrelated file chunks.

  ```ts
  import { openCryptomator } from "@okikio/opfs/crypto/cryptomator";
  import type { CryptomatorSource } from "@okikio/opfs/crypto/cryptomator";
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(
    configuration: Uint8Array,
    masterKey: Uint8Array,
    encryptedArchive: Blob,
    subtle: SubtleCrypto,
  ) {
    const vault = await openCryptomator(configuration, masterKey, { subtle });
    let plaintext: CryptomatorSource | undefined;
    try {
      plaintext = await vault.open(createBlobSource(encryptedArchive));
      const archive = await openZip(plaintext);
      const member = archive.entries.find((entry) => entry.name === "selected.txt");
      if (!member) throw new Error("The selected archive member is absent.");
      return await archive.read(member.id, { length: Math.min(1024, member.size), verify: false });
    } finally {
      try {
        await plaintext?.[Symbol.asyncDispose]();
      } finally {
        await vault[Symbol.asyncDispose]();
      }
    }
  }
  ```

  The selected format-8 SIV_GCM profile requires application-unlocked keys. It authenticates the configuration, ordinary
  names with their parent directory ID, and complete content chunks covering each returned range. A small preview can
  still require a complete 32 KiB plaintext chunk. ZIP checksum scope remains separate from chunk authentication.

  Original EOF, freshness, directory completeness and the mapping from names to content objects are not authenticated.
  Removing complete trailing chunks can produce a valid shorter object. Password unlocking, long-name lookup, traversal
  and writes remain separate work. Native cryptography is injected; no SDK enters production. The
  [guide](docs/crypto/cryptomator.md) explains cumulative budgets, disposal, cancellation and reciprocal independent
  fixtures.
- [00955d33](https://github.com/okikio/opfs/commit/00955d33be280a8046d105a1a008914f8dedcb1b) Preview selected LAS 1.2
  point columns without loading the whole cloud.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openLas } from "@okikio/opfs/dataset/las";

  export async function points(file: Blob) {
    const cloud = await openLas(createBlobSource(file));
    return await cloud.read({ count: Math.min(16, cloud.points), scale: "physical" });
  }
  ```

  Uncompressed point formats 0–3 retain raw coordinate and flag columns, optional GPS/RGB and explicitly scaled
  coordinates. Selected record ranges retain opening budgets and cancellation; native laspy and an independent record
  writer verify complete columns and raw extents. Header bounds remain unverified declarations. VLR payloads and record
  suffixes stay opaque, with selected VLR reads rather than implied CRS or ExtraBytes interpretation. There is no
  checksum, LAZ, COPC, other LAS version or writing claim. The [guide](docs/dataset/las.md) explains units, source
  ownership and physical overflow.
- [938c381e](https://github.com/okikio/opfs/commit/938c381e79154eb4a2216f91c41999437b901d3b) Read and conditionally
  replace opaque Memcached values over an explicitly acquired byte channel.

  ```ts
  import { openMemcachedClient } from "@okikio/opfs/memcached";
  import type { MemcachedOptionsType } from "@okikio/opfs/memcached";

  export async function replace(openChannel: MemcachedOptionsType["openChannel"], key: string, bytes: Uint8Array) {
    const client = await openMemcachedClient({ openChannel });
    try {
      const previous = await client.get(key);
      return previous === null
        ? await client.put(key, bytes, { mode: "add", flags: 0, expiry: { kind: "relative", seconds: 300 } })
        : await client.put(key, bytes, {
          mode: "cas",
          cas: previous.cas,
          flags: previous.flags,
          expiry: { kind: "relative", seconds: 300 },
        });
    } finally {
      await client.close();
    }
  }
  ```

  The classic ASCII client preserves binary values, unsigned 32-bit flags and exact unsigned 64-bit CAS strings. Every
  write explicitly replaces expiry and flags; expiry uses the pinned server's signed 32-bit storage parser. Successful
  channel acquisition transfers ownership, and ambiguous replies retire the connection without automatic retry. A lost
  mutation reply has an unknown outcome. Native server and independent pymemcache fixtures compare complete bytes and
  CAS conflicts. This cache client supplies no persistence, filesystem projection, CAS-protected deletion or
  authentication extension. The application owns transport security; the [guide](docs/provider/memcached.md) explains
  failure recovery and limits.
- [f32fcef8](https://github.com/okikio/opfs/commit/f32fcef80878b77e98fe7bef9252adcba977fcad) Preview a native QingStor
  object through `@okikio/opfs/qingstor`. The application provides its Fetch transport and native header signer.

  ```ts
  import { openQingStorSource } from "@okikio/opfs/qingstor";
  import type { QingStorSourceOptionsType } from "@okikio/opfs/qingstor";

  export async function preview(url: string, options: QingStorSourceOptionsType) {
    const source = await openQingStorSource(url, options);
    return source.read(0, Math.min(source.size, 4096));
  }
  ```

  Include `version_id` in the object URL for a historical revision. A range needs an exact extent, a matching ETag
  condition, and confirmation of the selected version. The caller can reopen the source after a stale revision or choose
  a different version.
- [c7b5e81d](https://github.com/okikio/opfs/commit/c7b5e81dee85f2a085ed751a3d323da2163b2c28) Stream a whole crawl into a
  WACZ, and check that its index points at real captures.

  **DEFLATE and ZIP64 in the ZIP writer.** A `createZipStream()` entry can set `compression: "deflate"`, and
  `zip64: true` lets entries and archives pass 4 GiB and 65,534 entries. ZIP64 fields appear only where a value needs
  them, so a small archive is the same bytes as before.

  ```ts
  import { createZipStream } from "@okikio/opfs/archive/zip/write";

  createZipStream([
    { name: "data.json", source: json, compression: "deflate" },
    { name: "photo.jpg", source: jpeg }, // STORED, the default
  ], { zip64: true, maxEntryBytes: 8 * 1024 ** 3, maxArchiveBytes: 64 * 1024 ** 3 });
  ```

  **WACZ compression by file type.** `createWaczStream()` keeps WARC files STORED, so CDXJ offsets stay byte ranges, and
  now DEFLATES the index, the page list, both manifests and extra files (an extra file can ask for `"store"`). It turns
  ZIP64 on, and `warcs` may be an async iterable.

  | Before                  | After                                  |
  | ----------------------- | -------------------------------------- |
  | every file STORED       | WARCs STORED; JSON and CDXJ DEFLATED   |
  | ZIP32 only, under 4 GiB | ZIP64 when the caps you set pass 4 GiB |

  **HTTP records and payload digests.** `createResponseRecord()` and `createRequestRecord()` build `application/http`
  records. For those blocks the WARC writer adds `WARC-Payload-Digest` and reports `status`, `mime` and `payloadDigest`
  to `onRecord`, which are the CDXJ `status`, `mime` and `digest` fields.

  **WARC segments.** `createSegments(records, { maxSegmentBytes })` writes `segment-000001.warc.gz` and up, starting a
  new file only between records. Each segment opens with a `warcinfo` record and goes straight into
  `createWaczStream()`. See `docs/archive/wacz.md` for the crawl-to-WACZ example.

  **Replay checks in `verify()`.** `openWacz(...).verify()` now follows every CDXJ line into its WARC: the file is
  STORED, the range fits, a record starts there with that length, it is a `response`, `resource` or `revisit` for that
  URL, and its status, media type and payload digest agree. Every page needs a replayable line. The report gains
  `records`, the number of lines that passed. A WACZ that passed before can now fail, when its index was wrong.

  Checked against Python's `zipfile`, `zlib`, `hashlib` and Base32, and Info-ZIP `unzip`: a 30-record, 6-segment WACZ
  with every CDXJ range, Target-URI, status, block digest and payload digest confirmed independently.
- [1a1e2f89](https://github.com/okikio/opfs/commit/1a1e2f89288f8918a691e2044bc93c86553e873f) Preview STORED files inside
  selected single-volume ARJ archives without extracting host files.

  ```ts
  import { openArj } from "@okikio/opfs/archive/arj";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource) {
    const archive = await openArj(source);
    const entry = archive.entries.find((value) => value.kind === "file" && value.readable);
    if (!entry) return undefined;
    return await archive.read(entry.id, { length: Math.min(256, entry.size) });
  }
  ```

  Header CRCs are mandatory. A default prefix read checks every byte of the selected member before returning owned
  output; a partial `verify: false` read reports pending integrity and avoids the full-member scan. CRC32 is not
  authentication. Names and comments remain inert, duplicate physical members retain distinct IDs, and nested sources
  borrow the caller's original resource. Native ARJ and 7-Zip fixtures compare complete original bytes, explicit
  directories and comments. Compressed members can expose supported header metadata but cannot be decoded; encryption,
  multivolume, recovery, nonzero extended headers and extraction are unsupported. The [guide](docs/archive/arj.md)
  explains budgets, cancellation, encoding policy and selected-read costs.
- [dcfebfdf](https://github.com/okikio/opfs/commit/dcfebfdf6c897df3777406e324757d97d0918fdb) Preview flat PLAIN Parquet
  columns whose data pages use Snappy compression.

  ```ts
  import { openParquet } from "@okikio/opfs/dataset/parquet";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(file: Blob) {
    const table = await openParquet(createBlobSource(file));
    const column = table.columns.find((entry) => entry.readable);
    if (!column) throw new Error("This file has no supported preview column.");
    return table.read(column.id, { offset: 0, length: Math.min(table.rows, 10) });
  }
  ```

  The reader bounds stored and decoded page sizes. When present, the page CRC checks the stored bytes before decoding.
  V2 pages keep their definition levels separate from the compressed values. Dictionary encoding remains outside this
  profile.
- [f16883a5](https://github.com/okikio/opfs/commit/f16883a5f55ddcb952d0863b4e386a557904abde) Preview WinZip AES DEFLATE
  members after complete ciphertext authentication and bounded compressed-byte decryption.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(
    archiveBytes: ArrayBuffer,
    password: Uint8Array,
    subtle: SubtleCrypto,
  ): Promise<Uint8Array | undefined> {
    const archive = await openZip(createBlobSource(new Blob([archiveBytes])));
    const entry = archive.entries.find((entry) => entry.kind === "file" && entry.encryption === "winzip-aes");
    if (!entry) return undefined;
    const options = {
      password,
      aes: { subtle, maxCiphertextBytes: 8 * 1024 * 1024, maxBlocks: 8192 },
      offset: 0,
      length: Math.min(entry.size, 4096),
      verify: false,
      maxSourceBytes: 9 * 1024 * 1024,
      maxDecodedBytes: 17 * 1024 * 1024,
      maxOutputBytes: 4096,
      maxRequests: 16,
    };
    const plan = archive.plan(entry.id, options);
    if (!plan.supported) throw new Error(`Preview exceeds policy: ${plan.reason}`);
    const result = await archive.read(entry.id, options);
    console.log(result.encryption, result.integrity, result.work);
    return result.bytes;
  }
  ```

  A prefix still authenticates and decrypts the whole compressed member. Full AE-2 DEFLATE reads report
  `full-member-decode` without claiming a plaintext CRC; AE-1 full reads also check CRC. See the
  [AES guide](docs/archive/zip/aes.md) for native codec trust, finite limits and cancellation ownership.
- [f1630fed](https://github.com/okikio/opfs/commit/f1630fed1f9de9894947b617192258cc9fc96780) Inspect explicitly supplied
  2D Shapefile components and preview selected geometry without loading a GIS runtime.

  ```ts
  import { openShapefile } from "@okikio/opfs/dataset/shapefile";
  import type { ShapefileSourcesType } from "@okikio/opfs/dataset/shapefile";

  export async function preview(sources: ShapefileSourcesType) {
    const dataset = await openShapefile(sources, { profile: "shp2d-dbf3" });
    const page = dataset.features({ limit: 64, maxScanned: 8192 });
    const first = page.features[0];
    if (!first) return { next: page.cursor };
    return { geometry: await dataset.read(first.id), attributes: await dataset.attributes(first.id) };
  }
  ```

  The main file establishes physical feature order. A supplied SHX is cross-checked; a supplied DBF preserves raw fixed
  fields and deleted-row alignment. No sibling discovery, CRS conversion, text or numeric decoding, topology repair or
  checksum guarantee is inferred. Selected geometry uses owned typed columns and retains opening budgets and signals.
  The [guide](docs/dataset/shapefile.md) defines supported shape types, component consistency and independent fixture
  limits.
- [4c94b8e9](https://github.com/okikio/opfs/commit/4c94b8e9c8393eed8a6f5f6f9bad78b0f0c14e18) Preview complete BAM
  alignment records through bounded, independently checked BGZF blocks.

  The optional `@okikio/opfs/dataset/bam` entry borrows a stable byte source, reads its header and ordinal reference
  dictionary, then yields owned record pages. A record can cross compressed blocks. Every visited block has its exact
  DEFLATE extent, CRC32 and decoded length checked before its bytes contribute to a record.

  ```ts
  import { openBam } from "@okikio/opfs/dataset/bam";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(file: Blob, signal: AbortSignal) {
    const bam = await openBam(createBlobSource(file), { signal });
    for await (const page of bam.records({ maxRecords: 20, signal })) {
      console.log(bam.header.references, page.records, page.end, page.verification, page.work);
    }
  }
  ```

  `maxRecords` is a deliberate preview count. Reaching it reports `preview` without probing an unread record, even when
  that count equals the true total. A separate lifetime policy bounds source, requests, decoded/output work, records and
  block attempts across opening and restarted iterators. Checked blocks are corruption evidence, not authentication or
  verification of unread records. The canonical physical final marker is a required first-profile restriction; an
  interior empty marker is not EOF.

  The source always remains caller-owned. Opening's signal applies only to opening; pass the same signal to iteration
  when both stages should share cancellation. Returned quality arrays own their bytes and remain caller-mutable. Missing
  sequence and missing quality are explicit null values. Ordered scalar auxiliary entries retain wire encodings;
  unsupported auxiliary values and long-CIGAR `CG` records fail before any part of that record escapes.

  See the [BAM guide](docs/dataset/bam.md) for coordinates, page endings, limits, recovery and native proof boundaries.
  Regional BAI/CSI queries, CRAM, writing, checkpoint resume and remaining auxiliary profiles are not included. Focused
  candidate tests passed on Deno, Node and Bun; installed-package and exact-head CI gates remain separate delivery
  checks.
- [9a49345e](https://github.com/okikio/opfs/commit/9a49345e29e407d8a3149069d2cbdfbbc7df784d) Decode a single modern LZ4
  frame incrementally with bounded blocks and explicit checksum scope. Observe finished after stream cleanup; already
  emitted prefixes cannot be retracted after a later footer error.

  ```ts
  import { createLz4Decoder } from "@okikio/opfs/codec/lz4";

  export async function decode(
    input: ReadableStream<Uint8Array>,
    output: WritableStream<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<void> {
    const decoder = createLz4Decoder(input, {
      ...(signal ? { signal } : {}),
      maxSourceBytes: 64 * 1024 * 1024,
      maxDecodedBytes: 64 * 1024 * 1024,
      maxOutputBytes: 64 * 1024 * 1024,
      maxRequests: 4096,
      maxInputChunkBytes: 65536,
      maxBlockBytes: 4 * 1024 * 1024,
      maxBlocks: 100000,
      outputChunkBytes: 65536,
    });
    try {
      // The caller supplies a temporary/quarantined destination if it cannot publish unverified prefixes.
      await decoder.stream.pipeTo(output, { preventClose: true });
      const result = await decoder.finished;
      if (result.status !== "complete") throw new Error("LZ4 decoding stopped before EOF.");
      console.log(result.integrity, result.verifiedBlocks, result.work);
    } catch (reason) {
      // cancel initiates teardown even when pipeTo rejected before acquiring a reader (for example, a locked destination).
      // finished owns the decoder's terminal failure, including cleanup errors.
      await decoder.stream.cancel(reason).catch(() => {});
      try {
        await decoder.finished;
      } catch (terminal) {
        // These are two observations of one decoder failure, not independent release events.
        if (terminal === reason) throw reason;
        throw new AggregateError([reason, terminal], "Destination/pipeline and LZ4 teardown failed.", {
          cause: reason,
        });
      }
      throw reason;
    }
  }
  ```

  See the [lz4 guide](docs/codec/lz4.md) for finite limits, ownership, unsupported profiles and recovery.
- [6c40f5c9](https://github.com/okikio/opfs/commit/6c40f5c957ab24ffc874d5d300bff056e3fb7297) Preview unencrypted ZIP
  BZip2 members through the existing ZIP reader.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(file: Blob, name: string) {
    const archive = await openZip(createBlobSource(file));
    const member = archive.entries.find((entry) => entry.name === name);
    if (!member) throw new RangeError("ZIP member does not exist.");
    return await archive.read(member.id, {
      length: Math.min(1024, member.size),
      bzip: { maxMemoryBytes: 8 * 1024 ** 2 },
    });
  }
  ```

  Method 12 uses the project-owned bounded BZip2 decoder. Before returning plaintext, it checks the covering block; a
  prefix still leaves the complete BZip2 stream and ZIP CRC pending. A full or explicitly verified read checks both
  complete checksums. Small previews can require a whole block transform, so decoded work and returned bytes have
  separate limits. Native Python, 7-Zip and libarchive fixtures compare every original byte. Encryption with method 12,
  randomized blocks and concatenated streams remain unsupported. The [guide](docs/archive/zip/bzip.md) explains work,
  cancellation and checksum scopes.
- [5634e1c0](https://github.com/okikio/opfs/commit/5634e1c059827737d0fef5f77d01d4a19f97c563) Read indexed XZ ranges with
  explicit selected-block verification and finite LZMA2 work.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openXz } from "@okikio/opfs/archive/xz";

  export async function preview(compressed: Blob): Promise<Uint8Array> {
    const archive = await openXz(createBlobSource(compressed));
    const result = await archive.read({ length: Math.min(4096, archive.size) });
    console.log(archive.metadata, result.checks, result.work);
    return result.bytes;
  }
  ```

  The single-stream LZMA2 profile supports CRC32, CRC64 and no payload check. Indexed metadata remains separate from
  payload evidence. Default reads drain and verify only selected blocks; explicit unchecked prefixes can cancel early
  with pending checks. CRC64 uses a private 2 KiB table and exact hexadecimal evidence, without a global cache or
  complete plaintext buffer. The [XZ guide](docs/archive/xz.md) explains declared sizes, cumulative budgets,
  cancellation and the unsupported SHA-256/filter-chain/concatenated-stream profiles. Native XZ, Python liblzma and
  7-Zip verify complete fixture bytes independently; checksum corruption controls exercise rejection. Checksums do not
  establish authenticity.
- [e63f4770](https://github.com/okikio/opfs/commit/e63f4770ae518b68e91803aa18253fec5d0bb373) Read selected age payload
  chunks with an explicitly unlocked file key.

  ```ts
  import { createDecipheriv } from "node:crypto";
  import { openAge } from "@okikio/opfs/crypto/age";
  import { createNodeAgeAead } from "@okikio/opfs/crypto/age/node";
  import type { ByteSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(
    ciphertext: ByteSource,
    fileKey: Uint8Array,
    subtle: SubtleCrypto,
    memberName: string,
  ): Promise<Uint8Array> {
    const age = await openAge(ciphertext, {
      profile: "age-v1-file-key",
      fileKey,
      subtle,
      aead: createNodeAgeAead({ createDecipheriv }),
    });
    try {
      const zip = await openZip(age.source);
      const member = zip.entries.find((entry) => entry.name === memberName);
      if (member === undefined) throw new Error("Archive member does not exist");
      return (await zip.read(member.id)).bytes;
    } finally {
      await age.dispose();
    }
  }
  ```

  The binary age v1 profile authenticates the original header and final chunk before exposing its plaintext size.
  Selected reads authenticate complete covering 64 KiB chunks; skipped middle chunks remain unchecked until explicit
  verification. Recipient unlocking, armor, encryption and credential discovery remain outside this profile. The
  ciphertext and crypto capabilities stay caller-owned; disposing the reader clears its owned scratch best-effort and
  joins borrowed work. The input file key and returned plaintext remain caller-owned; disposal does not erase them. A
  failed authentication barrier uses an explicit sanitized `AgeError("authentication", message)`. Other provider and
  setup faults keep their original reasons, so missing crypto support is not reported as a bad tag. Native
  ChaCha20-Poly1305 availability remains a caller capability, including when using the optional injected Node factory.

  See the [guide](docs/crypto/age.md) for supported profiles, costs, ownership and verification limits.
- [b2ef4dbd](https://github.com/okikio/opfs/commit/b2ef4dbde44d68cbb207e32e718c7f02f7725c3b) ### Import the mechanisms
  under every layer from advanced entry points

  Code that needs a mechanism the main entry points do not cover can now import it. Before this release, about 180
  exports in 49 modules were reachable only from inside the package: ETag precondition rules, the Deno KV generation
  protocol, the ZIP reader's stages, Kafka wire fields, archive work budgets and more. They are now published at
  advanced entry points, spelled with `_` before the last path segment, under the path of the layer that owns them:

  ```ts
  import { createArchiveAdapter } from "@okikio/opfs/view/_tree";
  import { createFileSystem } from "@okikio/opfs";

  // Build a read-only filesystem for an archive format the package does not read yet.
  // The view refuses links, duplicates, ".." traversal and file/directory collisions before any read.
  const entries = [{ id: 0, name: "notes/hello.txt", size: 5, kind: "file" }];
  const adapter = createArchiveAdapter("example", entries, async (entry, { offset, length }) => {
    return new TextEncoder().encode("hello").slice(offset, offset + length);
  });
  const fs = createFileSystem(adapter);
  console.log(await fs.readText("/notes/hello.txt")); // "hello"
  ```

  Each advanced module's documentation says what it is for, how it is called and which main entry point covers the usual
  case. Most callers never need them. They track the internal design more closely than main entry points, so expect them
  to change more often; a breaking change is still listed in the changeset with its migration.

  | Owner   | New advanced entry points                                                                                            |
  | ------- | -------------------------------------------------------------------------------------------------------------------- |
  | Root    | `_abort`, `_body`, `_bytes`, `_chunk`, `_close`, `_error`, `_handle`, `_hash`, `_iteration`                          |
  | Root    | `_lock`, `_pool`, `_publication`, `_range`, `_response`, `_sigv4`, `_stream`, `_sync`, `_writable`                   |
  | Root    | `_xml`                                                                                                               |
  | Archive | `archive/_error`, `archive/_budget`, `archive/_field`, `archive/_deflate`, `_lzx`, `_mszip`, `_xpress`               |
  | ZIP     | `archive/zip/types`, `archive/zip/_aes`, `_bzip`, `_cipher`, `_directory`, `_lzma`, `_member`, `_plan`, `_zipcrypto` |
  | Drivers | `driver/_local`, `driver/_writable`, `driver/deno-kv/_generation`, `driver/indexeddb/_observe`                       |
  | Kafka   | `kafka/_records`, `kafka/_session`, `kafka/_wire`                                                                    |
  | Formats | `content/_murmur`, `dataset/arrow/_columns`, `_flatbuffers`, `_framing`, `_schema`                                   |
  | Formats | `dataset/bam/_bgzf`, `dataset/bam/_record`, `transfer/_fields`, `view/_tree`                                         |

  `archive/zip/types` follows the `/types` rule: it exports the ZIP reader's data shapes. `docs/design.md`, section
  "Entry points: main, types and advanced", explains the three kinds of entry point.

  The Deno KV driver's `collect()` result now documents every counter. `truncated` is also true when `maxScans` or
  `maxPinScans` stops the pass, not only `maxDeletes`; the behavior is unchanged, and the earlier description was
  incomplete.
- [800a6c79](https://github.com/okikio/opfs/commit/800a6c79438be0b307146a733c11dbce985e8492) Decode BZip2 with bounded
  transformed block state and explicit verified-prefix costs.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { createBzipDecoder } from "@okikio/opfs/codec/bzip";

  export async function decode(file: Blob): Promise<ArrayBuffer> {
    const decoder = createBzipDecoder(createBlobSource(file), { maxOutputBytes: 16 * 1024 * 1024 });
    const [bytes, result] = await Promise.all([new Response(decoder.stream).arrayBuffer(), decoder.finished]);
    console.log(result.integrity, result.verifiedBlocks, result.work);
    return bytes;
  }
  ```

  A block is fully decoded and CRC-checked before its output is replayed into bounded chunks. The header bounds
  transformed state, not expanded plaintext. Cancelling a verified prefix leaves whole-stream checksum evidence pending;
  `finished` joins active borrowed callbacks after prompt stream cancellation. The [BZip2 guide](docs/codec/bzip.md)
  explains finite CPU, memory and byte policies, source read-ahead, terminal extent and deliberately unsupported
  randomized/concatenated profiles. Native bzip2, Python and 7-Zip check complete independent originals. Twelve
  benchmark workloads retain actual work and a labelled copy-only baseline without claiming universal throughput or
  authentication.
- [e1bf2dc5](https://github.com/okikio/opfs/commit/e1bf2dc51af179e14ea19af41f2c6d40d0f03acd) Authenticate compact
  direct-AES-GCM messages before previewing an embedded archive.

  ```ts
  import { openJwe } from "@okikio/opfs/crypto/jwe";
  import { openZip } from "@okikio/opfs/archive/zip";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function previewZip(
    encrypted: ByteSource,
    key: CryptoKey,
    subtle: SubtleCrypto,
  ): Promise<Uint8Array> {
    const message = await openJwe(encrypted, {
      profile: "jwe-compact-dir-a256gcm",
      key,
      subtle,
      maxEnvelopeBytes: 12 * 1024 * 1024,
      maxPlaintextBytes: 8 * 1024 * 1024,
    });
    try {
      const zip = await openZip(message.source);
      const entry = zip.entries.find((item) => item.name === "preview.txt");
      if (!entry) throw new Error("The archive has no preview.txt entry.");
      return (await zip.read(entry.id, { offset: 0, length: Math.min(entry.size, 4096) })).bytes;
    } finally {
      message.dispose();
    }
  }
  ```

  The optional reader requires a caller-selected A128GCM or A256GCM profile, a high-entropy direct key and an explicit
  `SubtleCrypto` capability. It authenticates the complete bounded message before returning an owned plaintext source.
  Selected plaintext reads can feed ZIP and other archive readers without extracting files to disk, but they still pay
  for whole-message authentication and buffering. Dispose the message after nested readers finish; earlier returned byte
  copies remain caller-owned.

  There is no key lookup, password derivation, encryption API, compressed JWE, JSON serialization or multi-recipient
  support. Symmetric authentication does not identify a sender or establish freshness. Published RFC 7520 bytes and
  pinned independent JOSE producer/consumer fixtures exercise the selected wire profiles; both implementations use
  native AES, so this is not an independent cryptographic primitive audit. The [guide](docs/crypto/jwe.md) explains
  authority, limits, cancellation and disposal.
- [f419db8b](https://github.com/okikio/opfs/commit/f419db8b71ce787856f63c9a388e41425bf8fd61) Read Snappy framed files
  one checked block at a time with `@okikio/opfs/archive/snappy`.

  ```ts
  import { readSnappy } from "@okikio/opfs/archive/snappy";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function inspect(file: Blob, signal: AbortSignal) {
    for await (const block of readSnappy(createBlobSource(file), { signal })) {
      console.log(block.byteLength);
    }
  }
  ```

  The reader checks CRC32C before returning each block and keeps decoded blocks within 64 KiB. Earlier blocks remain
  usable if a later block fails. The format has no terminal checksum, so it cannot detect truncation exactly at a chunk
  boundary.
- [e3358479](https://github.com/okikio/opfs/commit/e335847976073952e5f7c8a999e3fd326155473d) Preview original RAR5
  headers and STORED file ranges without extracting an archive.

  ```ts
  import { openRar } from "@okikio/opfs/archive/rar";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(blob: Blob): Promise<Uint8Array | undefined> {
    const archive = await openRar(createBlobSource(blob));
    const entry = archive.entries.find((entry) => entry.readable);
    return entry ? (await archive.read(entry.id, { length: Math.min(64, entry.size) })).bytes : undefined;
  }
  ```

  Original physical headers own the index; quick-open caches are ignored. Default CRC-present reads scan the complete
  member before returning a selected interval. Explicit `verify: false` reads only that interval and leaves CRC pending;
  a missing CRC is reported as not provided. The [guide](docs/archive/rar.md) explains finite budgets and unsupported
  compressed, encrypted, solid and volume profiles. Genuine vendor-produced archives match complete native
  7-Zip/libarchive outputs; the vendor tool is a one-time test producer, not a runtime dependency or continuing CI
  requirement.
- [525e69cd](https://github.com/okikio/opfs/commit/525e69cd9cd845bca0eab021fbb71759c6c5b342) Preview Apple-profile XAR
  members with separate TOC, archived-byte and extracted-byte checksum evidence.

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

  See the [xar guide](docs/archive/xar.md) for caller-owned resources, finite work and unsupported profiles.
- [a9b7ff96](https://github.com/okikio/opfs/commit/a9b7ff96aefdbccfeeb4d8029333462099dde44c) The built-in Drizzle driver
  and adapter have been removed. Applications can use the direct SQLite adapter for files stored as SQLite records, or
  supply their own record backend through `defineRecordDriver` and `createRecordAdapter`.

  For a new SQLite mount, supply the native SQLite connection. The application owns that connection and closes it after
  the filesystem closes.

  ```ts
  import { DatabaseSync } from "node:sqlite";
  import { createFileSystem } from "@okikio/opfs";
  import { createSqliteAdapter } from "@okikio/opfs/adapter/sqlite";

  const database = new DatabaseSync("files.sqlite");
  try {
    const files = createFileSystem(await createSqliteAdapter(database), { disposeAdapter: true });
    try {
      await files.writeFile("/example.txt", new TextEncoder().encode("stored in SQLite"));
    } finally {
      await files.close();
    }
  } finally {
    database.close();
  }
  ```

  Existing Drizzle tables keep their layout. To read them after upgrading, supply a record backend that preserves that
  layout, or migrate their records explicitly before opening them with the direct SQLite adapter.

  An application-owned backend can map file metadata and body storage to separate tables or services. Report the
  operations and guarantees that the backend implements. For an SQL searchable index over objects, keep byte ranges and
  publication in the object driver and store object identities and revisions in the index.
- [14c6ddb3](https://github.com/okikio/opfs/commit/14c6ddb3aa6a784135aff03045e40e8ca6f68511) Preview UDF 1.02 image
  members through bounded physical-partition indexing and exact recorded extents.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openUdf } from "@okikio/opfs/archive/udf";

  export async function preview(file: Blob): Promise<Uint8Array | undefined> {
    const archive = await openUdf(createBlobSource(file));
    const entry = archive.entries.find((entry) => entry.kind === "file");
    if (!entry) return undefined;
    const result = await archive.read(entry.id, { length: Math.min(4096, entry.size) });
    console.log(archive.metadata, result.integrity, result.work);
    return result.bytes;
  }
  ```

  This read-only profile validates descriptor tags, locations and CRC coverage before following one physical partition
  and ordinary directory/file records. Selected reads touch only covering short/long recorded extents; borrowed member
  sources retain opening cancellation and cumulative budgets. Complete known source/request costs are admitted before
  allocating output. Descriptor CRCs do not verify payloads or publishers. The [UDF guide](docs/archive/udf.md) explains
  finite index limits, physical identities, literal names and unsupported layouts. Genuine native images and explicitly
  labelled extent adaptations are checked through the independent UDF namespace against every complete original file.
  Ten benchmark workloads separate indexing and exact selected reads from a decoded Blob copy baseline.
- [68da8b29](https://github.com/okikio/opfs/commit/68da8b29e562e592cd81b789e9d1efe43022544b) Preview captures in a WACZ
  1.1.1 package with a plain CDXJ index and stored gzip WARC members.

  ```ts
  import { openWacz } from "@okikio/opfs/archive/wacz";
  import type { ByteSourceType } from "@okikio/opfs/source";

  export async function preview(source: ByteSourceType) {
    const collection = await openWacz(source, "indexes/index.cdxj");
    if (collection.captures.length === 0) return;
    const capture = await collection.openRecord(0);
    const record = capture.entries[0];
    if (record?.readable) return capture.read(record.id, { length: Math.min(record.size, 4096) });
  }
  ```

  The reader matches the index and WARC member to their manifest paths and sizes. It checks archive framing and the
  selected gzip record. Call `verifyResource()` to check one complete resource against its manifest SHA-256. Package
  authentication, writing, compressed indexes, and replay remain open.
- [b815d8db](https://github.com/okikio/opfs/commit/b815d8dbc271c906da3bfe850e0f22e5f781a7ff) Retain GCS metadata
  versions and reported CRC32C checksums, and pair metadata conditions with exact object generations.

  ```ts
  import { createGcsClient } from "@okikio/opfs/gcs";

  export async function removeObservedObject(bucket: string, token: string, key: string) {
    const client = createGcsClient({ bucket, token });
    const observed = await client.head(key);
    if (observed === null) return;
    if (observed.revision === undefined || observed.metageneration === undefined) {
      throw new Error("The provider omitted the versions required for guarded deletion.");
    }
    await client.delete(key, {
      revision: observed.revision,
      ifMetagenerationMatch: observed.metageneration,
    });
  }
  ```

  Native client and driver results preserve optional `metageneration` strings and canonical four-byte Base64 `crc32c`
  values through observations, listings and publication receipts. Omitted fields stay absent; null and malformed fields
  are rejected. Decimal tokens never pass through Number. A checksum is a provider observation, not verified bytes.

  Native reads, observations, deletion and upload initiation accept a metadata match paired with a positive generation.
  Rewrite can separately guard the source and destination. Invalid pairs fail before credentials or source acquisition;
  a provider 412 requires deliberate reconciliation. Upload guards are sent at initiation; final-publication rechecking
  is not established. Invalid final metadata retains unknown-publication errors rather than implying that no write
  occurred. Native driver types now retain provider-specific signatures; portable filesystem stat remains unchanged.

  The pinned official-SDK/emulator fixture compares reported metadata and complete bytes. Its emulator hardcodes
  metageneration "1" and does not enforce metadata guards; authored tests cover query construction and failures. Neither
  SDK metadata equality nor its disabled checksum validation proves content integrity. The
  [GCS guide](docs/provider/gcs.md) explains precision, recovery, checksum and native-service verification limits.
- [78700f65](https://github.com/okikio/opfs/commit/78700f659ebfefe770b0291ca1e0097ebaa30183) Read and transfer bounded
  opaque restic REST repository objects without loading a backup runtime.

  ```ts
  import { ResticClient } from "@okikio/opfs/restic";

  export async function firstPack(endpoint: string, authorization: string, subtle: SubtleCrypto) {
    const client = new ResticClient({ endpoint, credentials: () => authorization, subtle });
    const objects = await client.list("data");
    if (!objects.length) return undefined;
    return await client.readVerified({ kind: "data", id: objects[0]!.id });
  }
  ```

  Verified reads hash the complete bounded stored object before returning private bytes. The bytes remain encrypted pack
  representations: this client does not restore snapshots, decrypt packs, coordinate locks or enforce retention. Native
  V2 listings and exact range responses retain their own limits. The [guide](docs/provider/restic.md) explains streamed
  server-trusted downloads, explicit crypto and credential ownership, and unknown mutation outcomes. Genuine rest-server
  and the independent official restic CLI compare complete produced pack bytes in both directions; copying a pack to
  another repository does not establish that its key can decrypt it. No third-party runtime dependency is added.
- [02608e4b](https://github.com/okikio/opfs/commit/02608e4bd15bbbe1fe740cf63d98d4663de75f23) Index concatenated version
  1 Lzip members and read a selected member with its own CRC32 check.

  ```ts
  import { openLzip } from "@okikio/opfs/archive/lzip";
  import type { ByteSourceType } from "@okikio/opfs/source";

  export async function readLastMember(source: ByteSourceType) {
    const archive = await openLzip(source);
    return archive.read(archive.members.length - 1);
  }
  ```

  Opening walks the member headers and trailers without decoding payloads. The reported decoded sizes are declarations
  from the trailers. Read a member to verify its size, end marker, and CRC32. The source remains caller-owned.
- [7bf9a43d](https://github.com/okikio/opfs/commit/7bf9a43db3341b3a24620233c7217672331210f4) Read XZ files that use
  SHA-256 block checks (`xz --check=sha256`). Before this release `openXz` refused them with `unsupported-profile`; now
  a verified read hashes each selected block's decoded bytes and compares the result with the stored digest.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openXz } from "@okikio/opfs/archive/xz";

  export async function head(compressed: Blob): Promise<Uint8Array> {
    const archive = await openXz(createBlobSource(compressed));
    console.log(archive.check); // "sha256"
    const result = await archive.read({ length: Math.min(1024, archive.size) });
    console.log(result.checks[0]?.integrity); // "sha256-verified"
    console.log(result.checks[0]?.sha256); // the stored digest, 64 lowercase hex digits
    return result.bytes;
  }
  ```

  | Read                        | `integrity`       | Failure on a changed check |
  | --------------------------- | ----------------- | -------------------------- |
  | complete block, `verify` on | `sha256-verified` | `checksum-mismatch`        |
  | `verify: false` or a prefix | `pending`         | none                       |

  `XzArchive.check` gains `"sha256"`, `XzCheckType.integrity` gains `"sha256-verified"`, and `XzCheckType` gains
  `sha256`. Code that switches on these unions should add the new members. The hash runs over the decoder's chunks, so
  it keeps no copy of the block; it costs one more pass over decoded bytes. The digest detects corruption only and does
  not authenticate the producer. Reserved check IDs, Delta/BCJ filters and concatenated streams are still refused.

  Evidence: the genuine XZ Utils SHA-256 fixture now decodes, its digest matches Web Crypto, and changing any of its 32
  stored bytes fails verification on Deno, Node and Bun.
- [ec36ba22](https://github.com/okikio/opfs/commit/ec36ba223f94f20ed53a2761158ac3bbbc346455) Read selected byte ranges
  from a native Huawei Cloud OBS object through `@okikio/opfs/obs`.

  Supply the bucket object URL, a header signer, and a Fetch transport. The source checks the strong ETag and exact
  range, and verifies the version response when a version ID is requested. Symbolic links are refused.
- [175d9e4c](https://github.com/okikio/opfs/commit/175d9e4c1d637846873bbb705ca2c1b4191ff7d2) Find one capture in a large
  WACZ without reading its whole index, store repeated bodies once, and check each record's own digests.

  **Compressed CDXJ index.** `createWaczStream()` takes `indexFormat`. With `"zipnum"`, the sorted CDXJ lines go into
  gzip blocks of 256 lines in `indexes/index.cdx.gz` (STORED), and `indexes/index.idx` lists each block's first key,
  offset, length and sha256. This is the `cdxj-gzip-1.0` layout that Browsertrix Crawler writes and ReplayWeb.page
  reads. The default, `"auto"`, writes it once the CDXJ text reaches 50,000 bytes and a plain `index.cdxj` below that.

  ```ts
  import { createWaczStream } from "@okikio/opfs/archive/wacz/write";

  createWaczStream({ warcs, index, pages, indexFormat: "zipnum", indexBlockLines: 256 });
  ```

  **Lookup by URL.** `wacz.findRecords(url)` returns the CDXJ records for one URL, oldest first. With `index.idx` it
  reads that small file once and then only the one or two blocks that can hold the URL, checking each block's digest.
  Plain indexes are read whole once and kept.

  ```ts
  import { openWacz } from "@okikio/opfs/archive/wacz";

  const wacz = await openWacz(source);
  const [first] = await wacz.findRecords("https://example.com/");
  ```

  `@okikio/opfs/archive/wacz/zipnum` exposes `createZipnum`, `parseZipnum` and `findBlocks` for other tools.

  **Revisit records.** `createRevisitRecord({ ...capture, original })` writes a WARC 1.1 `revisit` record with the
  `identical-payload-digest` profile: the new response head, no body, and `WARC-Refers-To`, `WARC-Refers-To-Target-URI`,
  `WARC-Refers-To-Date` and `WARC-Truncated: length`. `original` is the earlier record's `onRecord` report.
  `getPayloadDigest(body)` returns the same `sha256:<base32>` value the writer computes, to find repeats before writing.
  A new record option, `payloadDigest`, sets `WARC-Payload-Digest` directly.

  ```ts
  const seen = new Map<string, WarcWrittenType>(); // filled from onRecord
  const original = seen.get(getPayloadDigest(capture.body));
  const record = original ? createRevisitRecord({ ...capture, original }) : createResponseRecord(capture);
  ```

  **Record digests in `verify()`.** `wacz.verify({ digests: { subtle: crypto.subtle } })` hashes each indexed record and
  compares `WARC-Block-Digest` with the block and `WARC-Payload-Digest` with the HTTP body. Records over
  `maxVerifyBytes` (default 1 MiB), chunked responses and revisits are not hashed. Without `digests`, nothing is hashed,
  as before. `verify()` also checks every compressed index block, and reports two pages that share an `id`.

  | Report field | Counts                                                           |
  | ------------ | ---------------------------------------------------------------- |
  | `blocks`     | compressed index blocks that matched their `index.idx` line, new |
  | `digests`    | records whose WARC digests matched, new; zero without `digests`  |

  **Padded Base32.** `WarcArchive.verifyBlock()` now accepts `WARC-Block-Digest` values with `=` padding, as warcio
  writes them.

  **Module layout.** `archive/wacz` types are also on `@okikio/opfs/archive/wacz/types`. The checks are public on
  advanced entries: `archive/wacz/_verify` (`checkReplay`, `checkZipnum`), `archive/wacz/_digest` and
  `archive/wacz/_manifest` (`checkManifest`). The main entry exports the same names as before.
- [1f73cae7](https://github.com/okikio/opfs/commit/1f73cae76b73fb66eb1e0a9cfc6222f6f83a0437) ### Store files in
  WebExtensions storage in Chrome, Firefox and Safari

  New `driver/extension` and `adapter/extension` entry points put an OPFS-shaped filesystem on top of a WebExtensions
  `StorageArea`. One driver covers `storage.local`, `storage.session`, `storage.sync` and the read-only
  `storage.managed`, because Chrome, Firefox and Safari expose the same area API.

  ```ts
  import { createExtensionAdapter, getStorageArea, watchStorageArea } from "@okikio/opfs/adapter/extension";
  import { createFileSystem } from "@okikio/opfs";

  const area = getStorageArea("local")!; // browser.storage.local or chrome.storage.local
  const fs = createFileSystem(createExtensionAdapter(area, { area: "local" }));

  await fs.mkdir("/notes");
  await fs.writeFile("/notes/today.md", "# Today");
  console.log(await fs.readText("/notes/today.md")); // "# Today"
  console.log(await fs.backend.getBytesInUse?.(null)); // the area itself, typed

  // See writes from the service worker, popups and content scripts.
  using subscription = watchStorageArea(area).subscribe((event) => {
    console.log(event); // { path: "/notes/today.md", change: "write", kind: "file" }
  });
  ```

  Importing the module reads no browser global. `getStorageArea(name)` looks in `browser.storage` and then
  `chrome.storage` only when you call it, and returns `undefined` where the area is missing.

  | Area      | Chrome | Firefox | Safari             | Behavior                                        |
  | --------- | ------ | ------- | ------------------ | ----------------------------------------------- |
  | `local`   | yes    | yes     | 14+                | `unlimitedStorage: true` removes the byte limit |
  | `session` | 102+   | 115+    | 16.4+              | memory only                                     |
  | `sync`    | yes    | yes     | stored, not synced | about 6 KB per file, 120 writes a minute        |
  | `managed` | yes    | yes     | no                 | always read only                                |

  Limits come from the area's own constants, so `inspect()` shows each browser's real numbers: `quota-bytes`,
  `item-bytes`, `item-count`, `writes-per-minute`, `writes-per-hour`, and a derived `file-bytes`. Each file is one item
  with base64 data. The driver checks the item size before calling the browser, so an oversized `sync` write fails with
  `quota-exceeded` and does not use one of the rate-limited writes. A browser quota rejection also maps to
  `quota-exceeded`. Files are not split across items in this release.

  `watchStorageArea()` returns an `@okikio/observables` Observable built on `area.onChanged`. The listener is added when
  you subscribe and removed when you unsubscribe. `@okikio/observables` is a new runtime dependency.
- [ed774b28](https://github.com/okikio/opfs/commit/ed774b28ebdb9eb13e35602401fa7a680fbdcec4) Use Git LFS Batch/basic
  transfers without discovering Git configuration or forwarding repository credentials to actions.

  ```ts
  import { LfsClient } from "@okikio/opfs/content/lfs";

  export async function read(
    endpoint: string,
    actionOrigin: string,
    oid: string,
    size: number,
    subtle: Pick<SubtleCrypto, "digest">,
  ): Promise<Uint8Array> {
    const client = new LfsClient({ endpoint, downloadOrigins: [actionOrigin], subtle });
    return await client.readVerified({ oid, size });
  }
  ```

  Canonical pointer bytes, bounded batches, explicit action-origin grants and distinct upload/verify acknowledgments
  keep native authority visible. Whole-object verification uses injected SHA-256 before exposing immutable copied
  ranges; unverified downloads remain streams. Unknown upload outcomes require reconciliation rather than automatic
  retry. The [Git LFS guide](docs/content/lfs.md) includes authenticated composition, secret ownership, finite memory
  costs and recovery. An independent official CLI and disposable Gitea server check complete transfer bytes in both
  directions. This native client does not publish refs, transform pointer extensions, resume uploads or create a
  filesystem projection.
- [a43a4cec](https://github.com/okikio/opfs/commit/a43a4cece0c973d48f24ec3d50ed3044f29d7332) Preview physical numeric
  ORC columns without a query engine.

  ```ts
  import { openOrc } from "@okikio/opfs/dataset/orc";
  import { createByteSource } from "@okikio/opfs/source";

  export async function preview(bytes: ArrayBuffer) {
    const dataset = await openOrc(createByteSource(new Uint8Array(bytes)), {
      maxSourceBytes: 64 * 1024 * 1024,
      maxDecodedBytes: 64 * 1024 * 1024,
      maxOutputBytes: 1024 * 1024,
      maxFooterBytes: 1024 * 1024,
      maxSelectedStreamBytes: 8 * 1024 * 1024,
      maxRows: 100,
    });
    const column = dataset.columns.find((column) => column.supported);
    if (!column) throw new Error("No physical numeric column is available.");
    const result = await dataset.read(column.id, {
      offset: 0,
      length: Math.min(100, dataset.rows),
    });
    return {
      name: column.name,
      values: result.values,
      validity: result.validity,
      stripes: result.stripes,
      work: result.work,
    };
  }
  ```

  This flat STRUCT profile reads uncompressed ORC 0.11/0.12 BOOLEAN, BYTE, SHORT, INT, LONG, FLOAT and DOUBLE columns
  with separate validity bytes. Selected stripes must use DIRECT encoding; integer RLEv2, nesting, generic compression,
  encryption and logical conversions remain unsupported. A small row selection still decodes complete covering column
  streams. The reader borrows a stable source and reports integrity as none because this profile supplies no checksum or
  authentication guarantee.

  See the [guide](docs/dataset/orc.md) for supported profiles, costs, ownership and verification limits.
- [3e8b8ce6](https://github.com/okikio/opfs/commit/3e8b8ce607becadcc7f0243e43bc435465e42af6) Read and mutate native
  Yandex Disk paths with explicit content credentials and asynchronous operation receipts.

  ```ts
  import { YandexClient } from "@okikio/opfs/yandex";

  async function readPrefix(
    path: string,
    getToken: () => Promise<string>,
    contentOrigins: readonly string[],
    initialOAuthOrigins: readonly string[],
  ): Promise<Uint8Array> {
    const disk = new YandexClient({
      token: () => getToken(),
      downloadOrigins: contentOrigins,
      downloadAuthOrigins: initialOAuthOrigins,
      maxBytes: 8 * 1024 * 1024,
    });
    return disk.read(path, { at: 0, length: 4096 });
  }
  ```

  The initial download receives the operation's OAuth token only on a separately granted origin; redirects permanently
  strip it. Upload links receive no OAuth. Pending mutation receipts require caller-owned reconciliation, and mutable
  paths are not immutable file identities. See the [Yandex guide](docs/provider/yandex.md) for bounded listing, extent
  checks, recursive deletion choices and the authored protocol evidence.
- [09b63225](https://github.com/okikio/opfs/commit/09b632251ca8d578d2cba2cac565a02ae2019b6c) Verify bounded Git
  SHA-1/SHA-256 loose objects before exposing copied payload ranges or inert tree entries.

  ```ts
  import { openGitObject } from "@okikio/opfs/content/git";
  import type { ByteSource } from "@okikio/opfs/source";

  async function previewBlob(
    source: ByteSource,
    oid: string,
    subtle: Pick<SubtleCrypto, "digest">,
  ): Promise<Uint8Array> {
    const object = await openGitObject(source, {
      algorithm: "sha256",
      oid,
      subtle,
      maxCompressedBytes: 16 * 1024 * 1024,
      maxObjectBytes: 8 * 1024 * 1024,
    });
    if (object.kind !== "blob") throw new TypeError("Expected a Git blob.");
    return object.source.read(0, Math.min(object.size, 4096));
  }
  ```

  Native zlib and whole-object hashing require finite materialization; no pack, traversal, publisher authentication or
  SHA1DC equivalence is claimed. See the [Git guide](docs/content/git.md) for ownership and budgets.
- [c4354a52](https://github.com/okikio/opfs/commit/c4354a529339f03ec3bea83da7a2d25496c66b46) Verify selected Arweave
  signatures and complete payload roots before previewing owned bytes.

  ```ts
  import { verifyArweaveTransaction } from "@okikio/opfs/content/arweave";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(
    expectedId: string,
    header: Uint8Array,
    payload: ByteSource,
    subtle: Pick<SubtleCrypto, "digest" | "importKey" | "verify">,
  ) {
    const transaction = await verifyArweaveTransaction(header, {
      expectedId,
      profile: "rsa4096-pss32-v2",
      subtle,
    });
    const verified = await transaction.verifyData(payload, {
      chunkProfile: "arweave-js-1.15.7",
      maxDataBytes: 8 * 1024 ** 2,
    });
    return await verified.source.read(0, Math.min(1024, verified.source.size));
  }
  ```

  The first preview reads and verifies the whole bounded payload before returning a private immutable snapshot; later
  ranges are owned copies. Header signatures, payload roots, computed owner addresses and chain inclusion have separate
  proof scopes. The selected RSA4096-PSS32 format-2 profile refuses other valid signature forms, including observed
  Node-SDK maximum-salt signatures. Native offline vectors retain both that refusal and explicit 32-byte-salt positives
  across chunk boundaries. The configured `arweave` client composes injected Fetch and crypto with the same
  verification, exact body bounds and inherited budgets. No transaction is posted, no wallet is acquired and no chain
  inclusion is claimed. The [guide](docs/content/arweave.md) explains the writer partition, full-read cost, ArFS
  composition and recovery.
- [c839d433](https://github.com/okikio/opfs/commit/c839d4330930fac342eed3b325adcc955c81f570) Read one Lzip version 1
  member and verify its decoded size and checksum before using its bytes.

  ```ts
  import { readLzip } from "@okikio/opfs/archive/lzip";
  import { createBlobSource } from "@okikio/opfs/source";

  export function unpack(file: Blob, signal: AbortSignal) {
    return readLzip(createBlobSource(file), { signal, maxOutputBytes: 8 * 1024 * 1024 });
  }
  ```

  The caller keeps ownership of the source. The reader retains the decoded member within the configured output budget.
  This profile accepts exactly one member with no trailing bytes.
- [f1630fed](https://github.com/okikio/opfs/commit/f1630fed1f9de9894947b617192258cc9fc96780) Publish opaque Google Cloud
  Pub/Sub messages and explicitly settle bounded deliveries through the native REST API.

  ```ts
  import { createPubsubClient } from "@okikio/opfs/pubsub";

  export async function publish(project: string, topic: string, token: string, bytes: Uint8Array) {
    const client = createPubsubClient({
      endpoint: "https://pubsub.googleapis.com/",
      project,
      fetch: globalThis.fetch.bind(globalThis),
      credentials: () => ({ authorization: `Bearer ${token}` }),
    });
    return await client.publish(topic, [{ bytes }]);
  }
  ```

  Applications own topics, subscriptions, credentials, processing and acknowledgement decisions. Native IDs and exact
  timestamp strings remain distinct from delivery tokens. Pull acquires delivery state; a lost response can leave an
  unknown outcome, and no mutating operation is automatically retried. An empty pull does not prove an empty backlog,
  and an acknowledgement does not prove exactly-once processing. The [guide](docs/provider/pubsub.md) explains
  cancellation, bounded JSON/bytes, explicit deadline changes and native-test limits. This is a message client, not a
  filesystem.
- [ee0f8ffc](https://github.com/okikio/opfs/commit/ee0f8ffcf9b03233d241b41263a9f612330222e9) Read selected guest bytes
  from standalone uncompressed QCOW2 images without mounting a filesystem.

  ```ts
  import { openQcow2 } from "@okikio/opfs/image/qcow2";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource) {
    const image = await openQcow2(source);
    const length = Math.min(512, image.size);
    return { mapping: image.map(0, length), result: await image.read({ offset: 0, length }) };
  }
  ```

  Versions 2 and 3 use bounded active mapping indexes, distinguish holes from explicit zeros and preserve
  borrowed-source budgets through nested guest sources. Selected logical bytes require no full virtual-disk allocation.
  Native QEMU fixtures compare every original raw byte, including images whose serialized L1 table ends before final
  cluster padding. Backing chains, compression, encryption, snapshots and guest filesystem interpretation remain
  unsupported. Mapping bounds do not verify reference-count values or authenticate payloads. The
  [guide](docs/image/qcow2.md) explains exact physical costs, cancellation, source identities and the conservative
  profile.
- [15793ddd](https://github.com/okikio/opfs/commit/15793ddd1381b5098d49b88078eb267f3f9963da) Decode LZ4 frames with the
  Wasm, Node-API or C ABI kernels. `createLz4Decoder` now takes the same `native` option as the XZ and ZIP readers. The
  block decoder and XXH32 run in the kernel; the frame, the source reads and the work ledger stay in TypeScript.

  ```ts
  import { createLz4Decoder } from "@okikio/opfs/codec/lz4";
  import { loadNative } from "@okikio/opfs/native/load";

  using loaded = await loadNative();
  const { stream, finished } = createLz4Decoder(file.stream(), { native: loaded.native });
  for await (const chunk of stream) consume(chunk);
  console.log((await finished).work); // the same counters as without `native`
  ```

  A decoder with any backend gives the same bytes, result, work counters and errors as the TypeScript decoder. Both
  kernels report a bad block by a code into one message table, so a corrupt block throws the same `FormatError` with the
  same message.

  Measured through the whole decoder on Node.js 26.13.1, Linux x64, 2 cores (decoded MiB/s):

  | Frame                                | TypeScript | Wasm | Node-API | C ABI |
  | ------------------------------------ | ---------- | ---- | -------- | ----- |
  | 130 KiB, mostly literals             | 323        | 557  | 521      | 552   |
  | 130 KiB, linked blocks, half matches | 245        | 442  | 546      | 521   |
  | 1.05 MiB, long matches               | 270        | 350  | 288      | 376   |

  `inspectNative()` now also reports the `lz4` backend. `Native` has an optional `lz4` member, so a custom kernel set
  can supply only the LZ4 kernels.
- [fc119b40](https://github.com/okikio/opfs/commit/fc119b409fb32058faf2fc484d3ba14a55f3c4a5) Publish confirmed AMQP
  messages and explicitly remove queued messages.

  ```ts
  import { AmqpClient, AmqpCompletionError, AmqpOutcomeError } from "@okikio/opfs/amqp";
  import type { AmqpChannel } from "@okikio/opfs/amqp";

  export async function exchangeMessage(
    openChannel: (options: { readonly signal: AbortSignal }) => Promise<AmqpChannel>,
    auth: { readonly user: string; readonly password: string },
    bytes: Uint8Array,
  ): Promise<Uint8Array | null> {
    const client = new AmqpClient({ openChannel, auth, vhost: "/owned" });
    try {
      const receipt = await client.publish("owned", "key", bytes);
      if (receipt.returned) throw new Error("Broker returned the unroutable message.");
      if (receipt.confirmation === "nack") {
        throw new Error("Broker negatively confirmed publication; routing may have partial effects.");
      }
      // The broker's queue and exchange already exist. This operation removes
      // whichever message is next; it need not be the message just published.
      const message = await client.take("owned", { autoAck: true });
      return message?.bytes ?? null;
    } catch (reason) {
      if (reason instanceof AmqpCompletionError) {
        // A complete native receipt survives a later cleanup failure. Record it
        // with the failure before deciding what your application should do next.
        throw reason;
      }
      if (reason instanceof AmqpOutcomeError) {
        // Do not automatically retry: either publication or dequeue may already
        // have happened. Application message IDs and broker topology own recovery.
        throw reason;
      }
      throw reason;
    }
  }
  ```

  The native AMQP 0-9-1 client uses fresh exclusive caller-supplied channels and requires TLS unless plaintext is
  explicitly admitted. Mandatory publication retains both the broker confirmation and any complete returned message. A
  queue take requires autoAck: true because delivery can remove the message before the caller receives a result.
  Applications own topology, TLS authentication, deduplication and recovery after uncertain effects; the client does not
  invent filesystem semantics, reconnect or retry mutations.

  See the [guide](docs/provider/amqp.md) for supported profiles, costs, ownership and verification limits.
- [e31bded0](https://github.com/okikio/opfs/commit/e31bded076d0573f2531d10d85e79f9a7af4c916) Resolve the Wasm kernels by
  name. JSR and npm now export the module as `@okikio/opfs/native/opfs.wasm`, so a bundler or host finds it without a
  path relative to `src/native/wasm.ts`.

  ```ts
  import { createWasmNative } from "@okikio/opfs/native/wasm";

  using native = await createWasmNative(await fetch(import.meta.resolve("@okikio/opfs/native/opfs.wasm")));
  const state = native.crc32(new TextEncoder().encode("123456789"));
  console.log(((state ^ 0xffffffff) >>> 0).toString(16)); // "cbf43926"
  ```

  Deno also loads the module as an import. `createWasmNative` accepts the `WebAssembly.Module` that a source-phase
  import gives:

  ```ts
  import source module from "@okikio/opfs/native/opfs.wasm";
  import { createWasmNative } from "@okikio/opfs/native/wasm";

  using native = await createWasmNative(module);
  ```

  The module exports only its version 1 ABI. Use it through `createWasmNative`; the raw exports are not a stable API.
- [bed05907](https://github.com/okikio/opfs/commit/bed0590799013f9d1d4470aa1c046294e5c7a54a) Use pCloud native IDs with
  exact uint64 identities, explicit signed origins and unknown-publication errors.

  ```ts
  import { PcloudClient } from "@okikio/opfs/pcloud";

  async function previewFile(
    fileId: string,
    getToken: () => Promise<string>,
    allowedContentOrigins: readonly string[],
  ): Promise<Uint8Array> {
    const cloud = new PcloudClient({
      endpoint: "https://eapi.pcloud.com", // Europe; US accounts use api.pcloud.com.
      token: () => getToken(),
      downloadOrigins: allowedContentOrigins,
      maxBytes: 8 * 1024 * 1024,
    });
    return cloud.read(fileId, { at: 0, length: 4096 });
  }
  ```

  See the [pcloud guide](docs/provider/pcloud.md) for caller-owned resources, finite work and unsupported profiles.
- [61a1f30a](https://github.com/okikio/opfs/commit/61a1f30ab667503af813b87f6e4bbf0ca4c540c9) Read verified UnixFS file
  ranges and literal directory entries through an explicitly supplied block reader.

  ```ts
  import { openUnixfs } from "@okikio/opfs/content/unixfs";
  import type { UnixfsBlockReaderType } from "@okikio/opfs/content/unixfs";

  export async function firstBytes(cid: string, blocks: UnixfsBlockReaderType, subtle: SubtleCrypto) {
    const file = await openUnixfs(cid, blocks, { subtle });
    if (file.kind !== "file") throw new Error("Expected a file CID");
    return await file.read({ offset: 0, length: Math.min(file.size, 64) });
  }
  ```

  Each acquired block is copied and independently checked against its SHA2-256 CID before interpretation. Selected reads
  can leave missing or inconsistent unselected descendants unexamined; `file.verify()` visits all file descendants,
  including zero-length children. Neither proves directory completeness or permanent availability. Literal directory
  lookup does not normalize paths or follow symlinks. The [guide](docs/content/unixfs.md) explains graph, memory and
  lifetime limits, inert metadata and the explicit native compatibility difference for nodes with both inline data and
  child links. Genuine offline Kubo output and separately labeled native-accepted wire variants compare complete
  original bytes; HAMT shards and other hash profiles remain unsupported. No transport or crypto capability is
  discovered on import.
- [362da150](https://github.com/okikio/opfs/commit/362da150f257a9951763b23ec89f0067921f87a1) Preview ordinary WIM LZX
  resources with exact chunk framing and explicit codec work.

  ```ts
  import { openWim } from "@okikio/opfs/archive/wim";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(blob: Blob, subtle: SubtleCrypto): Promise<Uint8Array | undefined> {
    const archive = await openWim(createBlobSource(blob), { subtle });
    const image = await archive.image(1);
    const entry = image.entries.find((entry) => entry.type === "file");
    return entry ? (await image.read(entry.id, { length: Math.min(64, entry.size) })).bytes : undefined;
  }
  ```

  Ordinary independent 32 KiB LZX chunks use WIM-specific framing and E8 reversal. Default whole-resource SHA-1 checks
  remain distinct from selected-chunk decoding; `lzxSteps`/`lzxBlocks` expose finite codec work without changing XPRESS
  metrics. The [guide](docs/archive/wim.md) distinguishes genuine verbatim/aligned producer fixtures from explicitly
  authored, native-accepted raw/multiblock fixtures. This profile does not imply CAB LZX, LZXD, LZMS, solid/split images
  or publisher authentication. Imports add no native codec or external runtime dependency.
- [63bdc663](https://github.com/okikio/opfs/commit/63bdc663c8717d8e4165ce8dcd35abb2ed5a864b) Publish binary JetStream
  messages and retrieve acknowledged sequences through an explicit channel capability.

  ```ts
  import { NatsClient } from "@okikio/opfs/nats";
  import type { NatsChannel, NatsMessageType } from "@okikio/opfs/nats";

  export async function save(
    openChannel: (options: { readonly signal: AbortSignal }) => Promise<NatsChannel>,
    token: string,
    bytes: Uint8Array,
    publishInbox: string,
    readInbox: string,
  ): Promise<NatsMessageType> {
    const client = new NatsClient({ openChannel, auth: { token } });
    const receipt = await client.publish("ORDERS", "orders.new", bytes, { inbox: publishInbox });
    try {
      return await client.get(receipt.stream, receipt.sequence, { inbox: readInbox });
    } catch (reason) {
      throw new Error("Publication was acknowledged, but the later read failed.", { cause: { receipt, reason } });
    }
  }
  ```

  The optional client uses native expected-stream publication and sequence-based retrieval. Each operation acquires and
  closes one exclusive caller-supplied channel; importing it opens no connection or credentials. Applications own TLS,
  stream provisioning, permissions, retention and unique reply inboxes. Native uint64 sequences remain decimal strings;
  message bytes are copied and timestamps retain their original server spelling.

  Publication is not retried automatically. Native deduplication is limited to the configured stream window. An unknown
  publication outcome and an admitted result followed by cleanup failure have distinct errors; a later read failure must
  not erase an already acknowledged publication. This is a native message client, with no filesystem projection or
  background consumer. The [guide](docs/provider/nats.md) explains transport ownership, receipts, bounded framing and
  recovery.
- [bd11f957](https://github.com/okikio/opfs/commit/bd11f95775ca911df27aee8b683316fb46b76159) Preview single-member
  LZMA1/LZMA2 7z payloads and bounded encoded directory headers.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openSeven } from "@okikio/opfs/archive/seven";

  async function preview(file: Blob): Promise<Uint8Array | undefined> {
    const archive = await openSeven(createBlobSource(file));
    const entry = archive.entries.find((entry) => entry.kind === "file" && entry.readable);
    if (!entry) return undefined;
    const result = await archive.read(entry.id, { length: Math.min(entry.size, 4096) });
    console.log(archive.headers, result.checks, result.decoding);
    return result.bytes;
  }
  ```

  Encoded metadata requires a complete decoded CRC before names are exposed. Packed-byte and decoded-member CRCs retain
  separate scopes. Default compressed previews decode the complete selected member; explicit unverified prefixes report
  pending termination and checksum evidence. Opening limits and signals remain active across later reads. Solid,
  encrypted and multi-coder/filter payloads remain unsupported. See the [7z guide](docs/archive/seven.md) for finite
  codec policy, lifetime budgets and independent 7-Zip/libarchive fixtures.
- [ee0f8ffc](https://github.com/okikio/opfs/commit/ee0f8ffcf9b03233d241b41263a9f612330222e9) Use one bounded RESP2 byte
  client with independently qualified Redis and Valkey servers.

  ```ts
  import { openRedisClient } from "@okikio/opfs/redis";
  import type { RedisChannel, RedisTtlType } from "@okikio/opfs/redis";

  export async function save(
    openChannel: (options: { readonly signal: AbortSignal }) => Promise<RedisChannel>,
    password: Uint8Array,
    value: Uint8Array,
  ): Promise<{ bytes: Uint8Array | null; ttl: RedisTtlType }> {
    const client = await openRedisClient({ openChannel, auth: { password } });
    const failures: unknown[] = [];
    try {
      const key = new Uint8Array();
      await client.put(key, value, { mode: "any", expiry: { kind: "relative", milliseconds: 30_000 } });
      return { bytes: await client.get(key), ttl: await client.ttl(key) };
    } catch (reason) {
      failures.push(reason);
      throw reason;
    } finally {
      if (!client.closed) {
        try {
          await client.close();
        } catch (reason) {
          if (failures.length) {
            throw new AggregateError([...failures, reason], "The operation and connection cleanup failed.", {
              cause: failures[0],
            });
          }
          throw reason;
        }
      }
    }
  }
  ```

  The caller supplies a new exclusive channel and credentials; the client owns the acquired connection. Binary keys and
  values retain native NX/XX and explicit expiry semantics, including empty keys and values. PTTL remains an
  observation, not a revision or survival promise. Complete native receipts differ from uncertain dispatched outcomes,
  which retire the connection without automatic retry. Independent SDK and CLI fixtures compare complete bytes on both
  servers. There is no filesystem projection, persistence or TLS qualification, transaction API, reconnect or
  streaming-value claim. The [guide](docs/provider/redis.md) explains transport security, finite admission and
  application recovery.
- [55b994af](https://github.com/okikio/opfs/commit/55b994af09b2656b675ab1d4796e0195d38cd961) Add `@okikio/opfs/native`:
  optional Wasm, Node-API and C ABI kernels for the CRC-32, CRC-64 and SHA-256 checks that the ZIP and XZ readers run.
  Pass one as `native`; without it, the readers use the TypeScript kernels as before. The TypeScript CRC-32 itself is
  now about 9.5 times faster, because it uses a slice-by-8 table that it builds on its first call.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openXz } from "@okikio/opfs/archive/xz";
  import { createWasmNative } from "@okikio/opfs/native/wasm";

  using native = await createWasmNative(await fetch(new URL("./opfs.wasm", import.meta.url)));
  const xz = await openXz(createBlobSource(file), { native });
  const { bytes } = await xz.read();
  ```

  The entries are `./native` (selection, `pure` and `inspectNative`), `./native/types`, `./native/wasm`
  (`createWasmNative`), `./native/node` (`createNodeNative`, which takes the loaded addon) and `./native/ffi`
  (`createFfiNative`, which takes the library path and the host's FFI handle). See
  [native kernels](docs/native/README.md).
- [19f2b051](https://github.com/okikio/opfs/commit/19f2b051d03b67cb3e9bf6248713b04ddcef19e9) Preview selected netCDF
  classic variables without loading every interleaved record or unrelated variable.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openNetcdf } from "@okikio/opfs/dataset/netcdf";

  export async function firstValues(file: Blob) {
    const dataset = await openNetcdf(createBlobSource(file));
    const variable = dataset.variables.find((item) => item.elements > 0 && item.type !== "char");
    if (!variable) return undefined;
    return await dataset.read(variable.id, { offset: 0, count: Math.min(16, variable.elements) });
  }
  ```

  CDF-1/CDF-2 raw numeric types retain their stored signedness and source missing-value mask; physical scaling is
  explicit. Record selection reads the chosen variable's slabs, with bounded segments and retained opening
  budgets/cancellation. There is no built-in checksum or authenticity claim. The [guide](docs/dataset/netcdf.md)
  explains packed-domain masking, unsigned-convention limits and the explicit, observable compatibility option for
  independently observed SciPy sole-record size declarations. Default parsing remains strict. Reciprocal netCDF-C/SciPy
  fixtures compare complete original values and native record subsets. HDF5/netCDF-4, CDF-5, streaming record counts and
  overflow large-variable profiles remain unsupported. Benchmarks retain original-byte preflights and separate indexing,
  selected ranges and full-variable work.
- [19d172a1](https://github.com/okikio/opfs/commit/19d172a1731ecfc4a0647093e5f3617af18aaa43) Preview selected FITS image
  values without reading or materializing every image pixel.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openFits } from "@okikio/opfs/dataset/fits";

  export async function firstPixels(image: Blob) {
    const dataset = await openFits(createBlobSource(image));
    const hdu = dataset.hdus.find((item) => item.elements > 0);
    if (!hdu) return undefined;
    return await dataset.read(hdu.id, { offset: 0, count: Math.min(16, hdu.elements) });
  }
  ```

  Raw values retain the stored numeric type, including exact BigInt64 values. The source undefined mask is separate from
  optional physical scaling. A selected read does not check the rest of its image: explicit `verify(id)` streams that
  HDU's complete padded bytes for separate DATASUM/CHECKSUM evidence. Checksums do not authenticate a publisher. The
  [guide](docs/dataset/fits.md) explains element order, bounds and retained parent cancellation. FITS TABLE extensions
  and compressed images refuse opening rather than inventing image offsets. Independent Astropy/CFITSIO producers and
  reciprocal consumers compare complete original arrays and selected ranges; benchmark lanes expose the cost of full-HDU
  verification separately from selected values.
- [0d336911](https://github.com/okikio/opfs/commit/0d336911658e72d37d840c85b3b1315103f7a452) Host a fixed OPFS mount in
  a dedicated worker, service worker, or iframe. A new `MessageChannel` supplies each client with a private port and its
  own close and idle timeout. Existing SharedWorker callers can continue using `connectOpfsWorker()` and can now choose
  classic startup or inject a ponyfill per connection.

  See [browser environments](./docs/environments.md#sessions-over-messageport) for a complete iframe handoff and the
  lifecycle limits for service workers.
- [f1630fed](https://github.com/okikio/opfs/commit/f1630fed1f9de9894947b617192258cc9fc96780) Preview BinHex attachments
  while preserving their separate data and resource forks.

  ```ts
  import { openBinHex } from "@okikio/opfs/archive/binhex";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource) {
    const archive = await openBinHex(source);
    const result = await archive.read("data", { length: Math.min(256, archive.dataSize) });
    return { name: archive.name, ...result };
  }
  ```

  Each read replays encoded content from the borrowed source. A verified data prefix checks its whole data fork, while
  resource and terminal evidence remain pending. Reading the resource fork also checks preceding data. Streaming output
  is provisional until its `finished` promise settles; CRC16 does not authenticate a publisher. Explicit compatibility
  options expose observed producer banner and padding differences. The [guide](docs/archive/binhex.md) explains retained
  budgets, cancellation, nested readers and native fixture limits. No host files are extracted.
- [89f80e96](https://github.com/okikio/opfs/commit/89f80e96fa0cfa6fe5eb0802d813fd14dd7cbef8) Open a single indexed WARC
  gzip record without reading preceding records.

  ```ts
  import { openWarcGzipRecord } from "@okikio/opfs/archive/warc/gzip";
  import type { ByteSourceType } from "@okikio/opfs/source";

  export async function preview(source: ByteSourceType, offset: number, length: number) {
    const archive = await openWarcGzipRecord(source, { offset, length });
    const record = archive.entries[0];
    if (!record?.readable) return;
    return archive.read(record.id, { length: Math.min(record.size, 4096) });
  }
  ```

  The supplied extent comes from the application's index. The reader checks the compressed member and retains one
  bounded decoded record. The pattern is intended for CDXJ and other indexes with exact compressed coordinates.
- [d73e3f86](https://github.com/okikio/opfs/commit/d73e3f86c0597f7a7278ba9de3cdd43e9db5c9ee) Preview Internet Archive
  ARC1.0 physical captures through bounded stored-block ranges. Explicit file-description separator profiles preserve
  genuine producer differences without changing declared byte extents.

  ```ts
  import { openArc } from "@okikio/opfs/archive/arc";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function previewArc(bytes: ArrayBuffer) {
    const archive = await openArc(createBlobSource(new Blob([bytes])));
    const capture = archive.entries.find((entry) => entry.kind === "record");
    if (!capture) return { archive, capture: undefined, preview: undefined };
    const preview = await archive.read(capture.id, { length: Math.min(capture.size, 64) });
    const storedBlock = archive.source(capture.id);
    return { archive, capture, preview, storedBlock };
  }
  ```

  Stored HTTP blocks retain response headers; framing supplies no checksum or authentication. See the
  [ARC guide](docs/archive/arc.md) for borrowed-source ownership, finite limits and interoperability evidence.
- [78b7c028](https://github.com/okikio/opfs/commit/78b7c028a5cc7a4c24df1c4c58a5bf01a769e23d) Preview GNU PAX sparse 1.0
  logical ranges without reading holes.

  ```ts
  import { openTar } from "@okikio/opfs/archive/tar";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(blob: Blob): Promise<Uint8Array | undefined> {
    const archive = await openTar(createBlobSource(blob));
    const entry = archive.entries.find((entry) => entry.sparse);
    return entry ? (await archive.read(entry.id, { length: Math.min(64, entry.size) })).bytes : undefined;
  }
  ```

  Entry size is logical. Sparse metadata separately retains the map, physical stored size and recorded extents. Hole
  bytes count against decoded/output limits while only intersecting recorded extents consume source requests. Opening
  ledgers and abort signals now persist through ordinary and sparse indexed reads, and source/options are captured
  before I/O. The [guide](docs/archive/tar.md) documents aggregate sparse limits, unchanged header-only integrity and
  strict refusal of sparse data by one-shot/compressed TAR routes. Genuine GNU tar files match complete
  Python/libarchive logical bytes; recorded 7-Zip sparse-byte differences are not counted as interoperability success.
- [d766e31a](https://github.com/okikio/opfs/commit/d766e31a73474d6d20a207f5cfc239cc76ddd45e) Decode LZMA, LZMA2 and XZ
  streams with the Wasm, Node-API or C ABI kernels. `createLzmaDecoder` now takes the same `native` option as the other
  decoders, and `openXz` passes its `native` option on to the LZMA2 decoder of each block. The dictionary, the
  probability model, the range coder and the symbol loop run in the kernel; the `.lzma` header, the LZMA2 chunk headers,
  the source reads, the termination checks and the work ledger stay in TypeScript.

  ```ts
  import { createLzmaDecoder } from "@okikio/opfs/codec/lzma";
  import { loadNative } from "@okikio/opfs/native/load";
  import { createBlobSource } from "@okikio/opfs/source";

  using loaded = await loadNative();
  const { stream, finished } = createLzmaDecoder(createBlobSource(file), { format: "alone", native: loaded.native });
  for await (const chunk of stream) consume(chunk);
  console.log((await finished).decisions); // the same count as without `native`
  ```

  A decoder with any backend gives the same bytes, result, work counters, yields and errors as the TypeScript decoder.
  The kernel stops where the TypeScript loop would await, so the source reads happen at the same points, and a step,
  decision, decoded-byte or output-byte limit fails at the same charge. The kernel charges a caller's `ledger` once each
  time it returns, not once per symbol. The ledger throws the same error, but after a failure its counts can be lower
  than with the TypeScript loop, because the failing batch is not added.

  Measured through the whole decoder on Node.js 26.13.1, Linux x64, 2 cores (decoded MiB/s):

  | Stream                                       | TypeScript | Wasm | Node-API | C ABI |
  | -------------------------------------------- | ---------- | ---- | -------- | ----- |
  | 195,117-byte `.lzma`, mostly literals        | 9.3        | 23   | 33       | 35    |
  | 2,297,152 bytes of LZMA2 with stored chunks  | 44         | 148  | 178      | 195   |
  | 2,400,000 bytes of LZMA2, almost all matches | 62         | 508  | 415      | 687   |

  `inspectNative()` now also reports the `lzma` backend, and `Native` has an optional `lzma` member. A kernel set
  without it keeps the TypeScript loop. The kernel state holds the same dictionary and model as the TypeScript decoder,
  so the memory policy does not change.
- [6fa0b812](https://github.com/okikio/opfs/commit/6fa0b812151b910f5003cdd956d2edf6dff551d5) Parse and write plain CDXJ
  index lines through `@okikio/opfs/archive/wacz/cdxj`.

  ```ts
  import { parseCdxj } from "@okikio/opfs/archive/wacz/cdxj";

  export function captureLocation(index: string, url: string) {
    return parseCdxj(index).find((row) => row.url === url);
  }
  ```

  The result tells the application which WARC file and byte extent to use. Resolve that filename against
  application-owned archive members. A matching index line does not verify the bytes at its location.
- [6c9abbe4](https://github.com/okikio/opfs/commit/6c9abbe45b94dcf639ad2612807399dea2286939) Publish GCS objects with
  explicit native Archive storage-class intent and retain the class in publication receipts.

  ```ts
  import { createGcsClient } from "@okikio/opfs/gcs";

  export async function saveArchive(bucket: string, token: string, key: string, bytes: Uint8Array) {
    const client = createGcsClient({ bucket, token });
    return await client.put(key, bytes, { storageClass: "ARCHIVE", ifNoneMatch: "*" });
  }
  ```

  The finite upload selector also supports STANDARD, NEARLINE and COLDLINE. Omitting it retains the bucket default.
  Reported classes remain distinct from user metadata, including unknown response values. Explicit upload sessions
  retain requested class intent; a final receipt that omits or changes it has unknown publication outcome and needs
  reconciliation. Archive objects remain online: Google's minimum storage duration is a billing rule, not a deletion
  lock or a thaw workflow. The [guide](docs/provider/gcs.md) describes the native client boundary and pending class
  transitions. Independent official Google SDK and pinned emulator tests compare complete bytes in both directions,
  class metadata and generation-bound ranges. They do not establish live IAM, billing, retention or durability behavior.
  The SDK is test-only; production retains its native Web API implementation.
- [2313cd73](https://github.com/okikio/opfs/commit/2313cd73cfeed9a9c31fb32dba32a11b202bead9) ### One bounded JSON parser
  for every reader

  Seven readers had their own copy of a JSON scanner: the OCFL inventory, ArFS metadata, the Arweave transaction
  envelope, the JWE protected header, the Cryptomator vault configuration, the restic REST V2 listing and Zarr `.zarray`
  metadata. They now all call `parseJson`. Each copy walked the text to check limits and repeated keys, then called
  `JSON.parse` on the same text again. `parseJson` reads the text once.

  Two hooks and three options let one parser carry each format's rules:

  | Option                 | What it does                                                                                                                                       |
  | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
  | `number(raw, path)`    | Converts one number. `path` is the key path, so a format can make the root `size` an exact integer and leave other numbers plain.                  |
  | `reserved(key, path)`  | Refuses a key. The default refuses `__proto__`, `constructor` and `prototype`. OCFL allows `__proto__` only as an algorithm label inside `fixity`. |
  | `maxBytes`             | Limits the decoded string length in UTF-8 bytes, not in escaped characters.                                                                        |
  | `wellFormed`           | Refuses strings with an unpaired surrogate, which have no single UTF-8 form.                                                                       |
  | `error(kind, message)` | Builds the error. `kind` is `length`, `limit`, `syntax`, `duplicate` or `reserved`.                                                                |

  ```ts
  import { parseJson, readSafeInteger } from "@okikio/opfs/_json";
  import { jsonError } from "@okikio/opfs/format/_error";

  const metadata = parseJson('{"name":"a.txt","size":42}', {
    label: "Example metadata",
    maxBytes: 4096,
    // Only the root `size` must be an exact integer.
    number: (raw, path) => path.length === 1 && path[0] === "size" ? readSafeInteger(raw) : Number(raw),
    // Limits become `budget-exceeded`, everything else `invalid-archive`.
    error: jsonError,
  });
  ```

  Behavior changes in the seven readers:

  - A malformed or repeated-key document is still refused with the same error class and code. The message text is now
    the same in every reader, for example `OCFL inventory JSON has a duplicate decoded key.`
  - The parsed objects have a `null` prototype until the reader's schema copies them.
  - In a restic listing, a document with more than the entry limit now stops at the token limit, before the whole text
    is read. It still throws `RangeError`.

  Speed, measured with `bench/json.bench.ts` on Deno 2.9.8 (x86-64 Linux, one run, mitata average): for a 1.6 MB
  OCFL-like inventory with 10,000 files, the replaced two-pass design took 16.0 ms, `parseJson` 5.1 ms and native
  `JSON.parse` (no limits, no duplicate check) 3.4 ms. For 16 KB with 100 files: 115 µs, 57 µs and 11 µs.
- [3f00b4f4](https://github.com/okikio/opfs/commit/3f00b4f4be799ccec7c29a223602c3e2244637f9) ### Refuse an S3 write
  condition that the service ignores

  Some S3-compatible services accept `If-Match` and `If-None-Match` and ignore them. A client with
  `conditionalWrite: false` still sent these headers, so a write that had to fail could replace another writer's object
  and report success. The client now refuses `ifMatch`, `ifNoneMatch` and `revision` before the first request.

  You can also ask a service which conditions it enforces:

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";
  import { probeConditionalWrites } from "@okikio/opfs/s3/probe";

  const probe = await probeConditionalWrites(createS3Client(options), { prefix: "tmp/" });
  const client = createS3Client({ ...options, conditionalWrite: probe.create && probe.replace });
  ```

  **Migration:** a client with `conditionalWrite: false` that passes a condition now gets a `TypeError`. Remove the
  condition where one program writes. Where several programs write, use a service that enforces conditions, or a new key
  for each version. `FileSystem.copyFile()` without `exclusive` works as before.
- [b3ad1d20](https://github.com/okikio/opfs/commit/b3ad1d20c449339c88b6cf1c21d62f40cf3947bb) Decode BZip2 streams with
  the Wasm, Node-API or C ABI kernels. `createBzipDecoder` now takes the same `native` option as the LZ4, XZ and ZIP
  readers. The Huffman and MTF symbols, the inverse BWT, the block CRC and the output replay run in the kernel; the
  headers, the source reads, the yields, the cancellation checks and the work ledger stay in TypeScript.

  ```ts
  import { createBzipDecoder } from "@okikio/opfs/codec/bzip";
  import { loadNative } from "@okikio/opfs/native/load";
  import { createBlobSource } from "@okikio/opfs/source";

  using loaded = await loadNative();
  const { stream, finished } = createBzipDecoder(createBlobSource(file), { native: loaded.native });
  for await (const chunk of stream) consume(chunk);
  console.log((await finished).steps); // the same count as without `native`
  ```

  A decoder with any backend gives the same bytes, result, work counters, yields and errors as the TypeScript decoder.
  The kernel stops where the TypeScript loop would await, so a yield callback runs at the same step counts, and a step
  or decoded-byte limit fails at the same charge. The kernel charges a caller's `ledger` once each time it returns, not
  once per symbol. The ledger throws the same error, but after a failure its counts can be lower than with the
  TypeScript loops, because the failing batch is not added.

  Measured through the whole decoder on Node.js 26.13.1, Linux x64, 2 cores (decoded MiB/s):

  | Stream                         | TypeScript | Wasm | Node-API | C ABI |
  | ------------------------------ | ---------- | ---- | -------- | ----- |
  | 210,000 random bytes, 2 blocks | 2.6        | 12.7 | 18.0     | 19.2  |
  | 58,048 bytes of short runs     | 59         | 186  | 144      | 189   |
  | 2,000,000 equal bytes          | 77         | 278  | 295      | 349   |

  `inspectNative()` now also reports the `bzip` backend, and `Native` has an optional `bzip` member. A kernel set
  without it keeps the TypeScript loops. The kernel state holds the same block table as the TypeScript decoder, so the
  memory policy does not change.
- [bd6cd8b9](https://github.com/okikio/opfs/commit/bd6cd8b903f7903870fe476b7c7d036d7e4a731e) Read and publish native
  CMIS documents without inventing filesystem paths.

  ```ts
  import { createCmisClient } from "@okikio/opfs/cmis";

  export async function preview(
    repository: string,
    repositoryUrl: string,
    rootUrl: string,
    id: string,
    authorization: string,
  ) {
    const client = createCmisClient({
      repository,
      repositoryUrl,
      rootUrl,
      credentials: () => ({ authorization }),
      maxBytes: 8 * 1024 ** 2,
    });
    const document = await client.get(id);
    if (document.baseType !== "cmis:document") throw new TypeError("Select a document.");
    return await client.read(document.id);
  }
  ```

  The CMIS 1.1 Browser Binding preserves typed properties, exact numeric text, opaque IDs, offset pages and native
  change tokens. Content reads are bounded complete current streams, without immutable-range or rendition claims.
  Creates and replacements require complete receipts; changed replacement IDs need explicit matching version-series
  metadata. Uncertain publication is observable and must be reconciled before retry. Native archival Apache server/SDK
  tests compare all bytes and stale-token conflicts. That fixture does not install an authentication filter, so it does
  not qualify native authentication enforcement. No Java runtime or SDK enters production. The
  [guide](docs/provider/cmis.md) explains credential targets, versioning scope, costs and recovery.
- [b4aa479d](https://github.com/okikio/opfs/commit/b4aa479d42f9acc85f64cda65103be40e09bc8e1) Preview selected
  uncompressed Zarr v2 numeric arrays through an explicit snapshot store.

  ```ts
  import { openZarr } from "@okikio/opfs/dataset/zarr";
  import type { ZarrStore } from "@okikio/opfs/dataset/zarr";

  export async function firstValues(store: ZarrStore) {
    const array = await openZarr(store);
    return await array.read({ count: Math.min(16, array.elements) });
  }
  ```

  The store owns namespace stability, including absent keys, and lends byte sources. Reads retain opening budgets and
  cancellation, select chunk extents, normalize C/F storage to logical C order and preserve exact 64-bit integers. A
  separate object ledger counts lookups even when a chunk is absent. The fill mask identifies synthesized absent-chunk
  values, not semantic missing data. Independent NumPy/Zarr fixtures cover complete arrays and reciprocal authored
  chunks. There is no checksum claim; compressors, filters, groups, v3 and structured/string types remain unsupported.
  See the [guide](docs/dataset/zarr.md) for a complete store example and ownership requirements.
- [ee0f8ffc](https://github.com/okikio/opfs/commit/ee0f8ffcf9b03233d241b41263a9f612330222e9) Preview uncompressed
  classic GeoTIFF windows through an optional dataset reader.

  ```ts
  import { openGeotiff } from "@okikio/opfs/dataset/geotiff";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource) {
    const raster = await openGeotiff(source, { profile: "classic-geotiff-raw" });
    const image = raster.images[0];
    if (!image) throw new Error("No raster image was admitted.");
    const rectangle = { x: 0, y: 0, width: Math.min(64, image.width), height: Math.min(64, image.height) };
    const planned = raster.plan(image.id, rectangle);
    return { planned, pixels: await raster.read(image.id, rectangle), declarations: image.geo };
  }
  ```

  The reader borrows one stable source and plans exact row-span work before reading selected owned numeric samples.
  Uncompressed strips and padded tiles support both byte orders and selected integer/float profiles. Raw block sources
  preserve physical bits; logical windows exclude tile padding and do not promise NaN payload bits. Geospatial tags
  remain unresolved declarations, with no reprojection, color conversion, COG certification or checksum claim. Native
  GDAL and tifffile fixtures check complete original samples and physical blocks; GDAL and libtiff share a backend. The
  [guide](docs/dataset/geotiff.md) explains admission, retained budgets, cancellation and unsupported layouts.
- [938c381e](https://github.com/okikio/opfs/commit/938c381e79154eb4a2216f91c41999437b901d3b) Inspect uncompressed MCAP
  recordings and preview opaque message bytes without loading a serialization decoder.

  ```ts
  import { openMcap } from "@okikio/opfs/dataset/mcap";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource) {
    const recording = await openMcap(source, { profile: "mcap0-uncompressed" });
    const page = recording.messages({ limit: 64, maxScanned: 8192 });
    const first = page.messages[0];
    if (!first) return { channels: recording.channels, next: page.cursor };
    return await recording.read(first.id, { length: Math.min(256, first.size) });
  }
  ```

  The reader scans physical records and uncompressed chunks, preserves exact bigint timestamps and pages messages within
  separate result and scan limits. Sparse pages can be empty and still carry a continuation cursor. Selected reads name
  their checked chunk or attachment CRC scope; ordinary unchunked messages require an explicit whole-data check. Raw
  payload sources remain unchecked and borrow the original resource. Independent Python writer/reader paths verify
  complete native bytes and the zero-summary footer CRC, but do not establish cross-vendor conformance. Compressed
  chunks, index-driven lookup, payload decoders and authenticity are unsupported. The [guide](docs/dataset/mcap.md)
  explains lifetime budgets, cancellation and verification costs.
- [93970447](https://github.com/okikio/opfs/commit/939704476584b0419a8e2977b4030f0f73ee8d23) Resume a known-length HTTP
  upload while keeping byte progress separate from application publication.

  ```ts
  import { createUploadClient, UploadSessionSchema } from "@okikio/opfs/upload";
  import type { UploadSessionType } from "@okikio/opfs/upload";

  export async function resume(
    target: string,
    saved: UploadSessionType,
    acknowledgedOffset: number,
    original: Uint8Array,
    saveOffset: (offset: number) => Promise<void>,
  ) {
    const client = createUploadClient({ profile: "draft-15", target });
    const upload = client.open(UploadSessionSchema.parse(saved), { acknowledgedOffset });
    let { offset } = await upload.status();
    while (offset < original.length) {
      const next = await upload.append(offset, original.subarray(offset, Math.min(offset + 65536, original.length)));
      if (next.kind === "terminal") return next.receipt;
      offset = next.offset;
      await saveOffset(offset);
    }
    return await upload.finish();
  }
  ```

  Create a resource with `client.create({method:"POST",size:original.length})`, then atomically persist its descriptor
  and a verified source identity before sending content. The example assumes exclusive ownership of the saved resource,
  the same verified original bytes and application-owned checkpoint persistence. Inject authentication when required.
  Losing creation's resource URL can leave an unknown remote attempt; do not blindly create another one.

  This explicit Internet-Draft 15 profile uses interop10; it is separate from tus and is not a final RFC. HEAD
  reconciles the server offset after a lost acknowledgement. Reaching the known length does not complete the upload:
  `finish()` sends a separate completing request. A terminal receipt can contain an application error or 202, and a
  completed resource can disappear before its final response is recovered. Neither case becomes an invented storage
  success or safe retry.

  Pinned independent server fixtures and actual client process kills verify complete published bytes after append/final
  reply loss. The server implements the exercised canonical interop10 dialect, not every draft15 extension. The
  [guide](docs/transfer/upload.md) explains structured fields, limits, credentials, cancellation and publication
  uncertainty.
- [73cadaf5](https://github.com/okikio/opfs/commit/73cadaf5a34fa949e8a4bfe92d3b61b00e5167ac) ### Read a file's revision,
  write only if it has not changed, and reach the client behind a filesystem

  `fs.stat()` now returns the backend's revision for a file: an ETag on S3, Azure Blob and R2, a generation on Google
  Cloud Storage, and a version ID on native Backblaze B2. Pass it back to `writeFile()` to replace only that exact
  version. If another writer changed or removed the file since your stat, the write throws `locked` and writes nothing:

  ```ts
  const stat = await fs.stat("/settings.json");
  if (stat.kind === "file" && stat.revision) {
    await fs.writeFile("/settings.json", JSON.stringify(next), { ifRevision: stat.revision });
  }
  ```

  The check is atomic. The adapter compares the revision, then uploads with the provider's own precondition, so a writer
  that lands between those two steps makes the upload fail too. It works where `fs.inspect().adapter.native.revisions`
  is true: S3, Azure Blob, Google Cloud Storage and R2. Native B2, Swift and Cloudflare KV report revisions but cannot
  condition a write, so `ifRevision` throws `not-supported` there instead of writing without the check. Adapters without
  revisions, such as memory, IndexedDB and local disks, also throw `not-supported`.

  A filesystem also exposes the client, database or store its driver borrows as `fs.backend`, typed by the adapter that
  made it. Provider operations with no file meaning no longer need a second variable:

  ```ts
  const fs = createFileSystem(createB2Adapter(client));
  const stat = await fs.stat("/reports/q3.csv");
  if (stat.kind === "file" && stat.revision?.kind === "version") {
    // B2 only: delete this one version permanently. fs.remove() hides the name and keeps old versions.
    await fs.backend.deleteVersion(await fs.backend.getFileInfo(stat.revision.value));
  }
  ```

  Object drivers (S3, Azure, GCS, R2, B2, Swift) set `backend` to their client. Other drivers leave it `undefined` for
  now. The caller still owns the object: closing the filesystem does not close it.

  Type changes for code that builds its own drivers or adapters:

  | Before                                                 | After                                                                                |
  | ------------------------------------------------------ | ------------------------------------------------------------------------------------ |
  | `ObjectRevisionType` from `@okikio/opfs/driver/object` | `RevisionType`, also exported from `@okikio/opfs` and `@okikio/opfs/driver/file`     |
  | `Driver`, `Adapter`, `ObjectDriver`, `FileSystem`      | The same names, with an optional `Backend` type parameter that defaults to `unknown` |
  | `FileDriverStatType` (file)                            | Adds optional `revision`                                                             |
  | `FileDriverWriteOptionsType`                           | Adds optional `ifRevision`                                                           |
  | Adapter capabilities                                   | Add optional `revisions`                                                             |

  Existing code compiles unchanged, except code that implements `FileSystem` itself, which must add `backend`.
- [52f9e1d1](https://github.com/okikio/opfs/commit/52f9e1d173fc3fa1a83a21519f7474613d2d5875) Preview selected contiguous
  numeric datasets in an explicit classic HDF5 profile.

  ```ts
  import { openHdf5 } from "@okikio/opfs/dataset/hdf5";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource, name: string) {
    const file = await openHdf5(source, { profile: "classic-contiguous" });
    const dataset = await file.dataset(name);
    return await dataset.read({ offset: 0, count: Math.min(256, dataset.elements) });
  }
  ```

  The selected legacy root tree exposes literal direct links and allocated contiguous standard integer/IEEE datasets.
  Typed results preserve integer64 values as BigInt and keep stored values separate from physical interpretation.
  Selected reads avoid other dataset payloads; metadata, dimensions, allocations, cumulative budgets and ancestor
  cancellation remain bounded. This layout provides no checksum or authentication. Genuine h5py/HDF5 files and h5dump
  compare complete original bytes, while unsupported layouts remain retained refusal examples. Both native tools use
  HDF5 and do not constitute two independent HDF implementations. Chunked/filtered data, arbitrary types, recursive
  traversal, writes and netCDF-4 interpretation remain unsupported. The [guide](docs/dataset/hdf5.md) describes the
  exact profile and limits.
- [5399bd5e](https://github.com/okikio/opfs/commit/5399bd5ef92d69a4c1b66b5a9db74b1485002b66) Preview selected Arrow IPC
  columns through an indexed source or a forward stream.

  The optional `@okikio/opfs/dataset/arrow` entry reads uncompressed V5 little-endian files and modern IPC streams with
  six flat physical types: int32, int64, float64, boolean, UTF8 and binary. A record batch contains equally sized
  columns. Indexed access can reach the final batch without reading earlier batch bodies. A forward stream consumes
  earlier messages in order and yields one bounded batch on demand. Neither operation creates a filesystem or row
  objects.

  This complete function accepts a caller-supplied Blob, selects the first physical column from the final batch and
  returns its owned values and separate null mask. Inspect `dataset.columns` before choosing ordinals for another
  schema.

  ```ts
  import { openArrow } from "@okikio/opfs/dataset/arrow";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(file: Blob) {
    const dataset = await openArrow(createBlobSource(file), {
      maxSourceBytes: 8 * 1024 * 1024,
      maxRequests: 64,
      maxBufferBytes: 2 * 1024 * 1024,
      maxOutputBytes: 8 * 1024 * 1024,
      maxRows: 100_000,
    });
    if (dataset.batches.length === 0) return undefined;
    const result = await dataset.read(dataset.batches.length - 1, [0]);
    console.log(result.work, result.scope, result.integrity);
    return result.columns[0];
  }
  ```

  A validity byte of one means present; zero means null, even when a value slot contains zero or empty bytes. Int64
  stays exact in `BigInt64Array`. Float64 preserves signed zero and NaN value semantics. Binary columns use a contiguous
  payload and offsets rather than an object per row. Returned values own their storage.

  Opening validates the footer geometry and matching embedded/footer schemas. Reading admits the selected batch's
  metadata and validates only selected payloads. Unselected messages, gaps and payloads are not whole-file verification.
  The result always reports `integrity: "none"`: this IPC profile supplies no content checksum or authentication.
  Rendering 20 rows still decodes each selected column's complete batch, under finite source, request, buffer, row and
  output limits. Text output uses a conservative storage allowance, not an exact heap measurement.

  `openArrow` borrows its stable source and never closes it. `readArrow` acquires its stream reader on first demand and
  cancels the underlying stream on abort, failure or early return, then awaits cleanup and releases the lock. The stream
  accepts explicit EOS followed by EOF or clean message-boundary EOF; partial frames and trailing bytes fail. It does
  not create durable resume checkpoints. Dictionary, nested, compressed, legacy, big-endian and other physical types
  remain explicitly unsupported.

  See the [Arrow guide](docs/dataset/arrow.md) for complete file and stream examples, read-cost diagrams, validation
  scopes, ownership and recovery. Native evidence uses a pinned Arrow C++ writer/reader against authored original
  values; that does not imply two-engine interoperability or support for the full Arrow format.
- [b2a5a141](https://github.com/okikio/opfs/commit/b2a5a141aea16194cf5398df4b17d1dac3dda05d) Read and write bounded
  Netlify Blobs objects through an explicitly configured first-party client. Applications supply Fetch, an account API
  authority, site, store, bearer and permission to use each negotiated data URL. Account credentials stay on the API
  request; signed data requests never inherit that bearer, even on the same origin. No production Netlify SDK
  dependency, environment discovery, filesystem adapter or background retry is added.

  The client follows the API exchange observed in SDK 11.1.7 under the explicit profile `netlify-blobs-11.1.7-api-v1`.
  This is versioned wire compatibility, not a stable Netlify REST specification or complete SDK parity. The first
  profile supports owned full-byte GET/PUT, HEAD, one listing page and unconditional DELETE.

  The authored benchmark compares a 128 KiB owned-array copy with the client's two-request GET and PUT against an
  in-memory transport. Full-byte checks run outside timing; labels report requests, response bytes and body-read steps.
  These workloads have different validation costs and do not measure the official SDK or live Netlify service. Benchmark
  preflight passed its full-byte correctness checks; numerical results are not reported here.

  This complete function creates a small report only if absent. The application supplies its actual approved data
  origin; an unrecognized signed URL is refused before the payload request starts.

  ```ts
  import { createNetlifyClient, NETLIFY_PROFILE } from "@okikio/opfs/netlify";
  import type { FetchType } from "@okikio/opfs/netlify";

  export async function createReport(
    site: string,
    token: string,
    dataOrigin: string,
    fetch: FetchType,
    bytes: Uint8Array,
    signal: AbortSignal,
  ) {
    const client = createNetlifyClient({
      profile: NETLIFY_PROFILE,
      api: "https://api.netlify.com",
      site,
      store: "reports",
      token,
      fetch,
      authorizeDataURL: (url) => new URL(url).origin === dataOrigin,
    });
    return await client.put("daily/report.bin", bytes, { condition: { kind: "new" }, signal });
  }
  ```

  The default policy copies at most 1 MiB of object bytes and limits JSON, headers, metadata, entries, requests,
  response bytes and body-read attempts. Each operation has a deadline and joins owned request/body cleanup. Injected
  Fetch must honor AbortSignal and must not add hidden mutation retries. These are implementation safety limits, not
  service quotas or exact heap measurements.

  PUT conditions stay on the final data request. A 409/412 conditional response reports `modified: false` as that final
  observation; it does not prove that previous attempts left the object unchanged. A dispatched mutation without an
  admitted completion throws `NetlifyPublicationError` with outcome `unknown`. A known acknowledgement followed by
  cleanup or admission failure throws `NetlifyCompletionError` with the retained receipt. Applications reconcile
  uncertain keys before retrying.

  ETag and size observations remain optional. Metadata reads return bounded JSON as `unknown`; metadata writes remain
  outside this first profile even though Node-local Unicode reads passed. Keys use a deliberate ASCII segment subset,
  while listing preserves broader native identities without promising they can be read through that subset. There are no
  ranged reads, stable remote byte sources, authentication guarantees, resumable uploads or ObjectDriver semantics in
  this profile.

  The source and export map are implemented. Authored request tests passed in Deno, Node and Bun, and a separately
  admitted candidate passed reciprocal full-byte checks against the official Node SDK/local server. The extracted
  package passed Node/Deno/Bun consumers, strict declarations, import safety and selective adoption with all 171 exports
  checked. CI results are recorded against exact commits on the pull request. The local fixture does not qualify a
  production Netlify deployment, browser SDK fallback, range source or filesystem driver. See the
  [Netlify guide](docs/provider/netlify.md) for the two-request diagram, complete recovery function and implementation
  limits.
- [7613485e](https://github.com/okikio/opfs/commit/7613485efcfa00fed8b438b94571c0b769efc04e) Read bounded S3 ranges with
  an owned byte buffer and source revision through the Rust-backed S3 adapter.

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";
  import { readS3Range } from "@okikio/opfs/s3/rust";
  import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";

  export async function preview(client: ReturnType<typeof createS3Client>, key: string) {
    using rust = await createEmbeddedWasmNative();
    return await readS3Range(client, rust, key, 0, 4096);
  }
  ```

  The S3 client supplies authentication and HTTP transport. The adapter checks the range response against the ETag
  observed during HEAD and returns the bytes only after receiving the complete selected range. Reads that reach EOF
  return the available bytes. See [the Rust S3 guide](docs/provider/s3-rust.md) for the native and Wasm options.
- [450264bc](https://github.com/okikio/opfs/commit/450264bce1b2877f667f7f5f0d784460304047d4) Add explicit original
  Glacier vault archive uploads, retrieval jobs, completed-output previews, and multipart operations.

  ```ts
  import { createGlacierClient } from "@okikio/opfs/glacier";
  import type { GlacierOptionsType } from "@okikio/opfs/glacier";

  export async function readPreview(options: GlacierOptionsType, completedJobId: string) {
    const client = createGlacierClient(options);
    const source = await client.openOutput(completedJobId);
    return await source.read(0, Math.min(source.size, 4096));
  }
  ```

  Applications inject Fetch, SubtleCrypto, a clock, credentials, and vault scope. They own retrieval cost, polling,
  durable IDs, and explicit cleanup. The client never starts a paid retrieval from a byte read. Completed job output is
  finite and can expire; pending/failed jobs are refused. Exact output reads distinguish byte admission from service or
  caller checksum evidence.

  Single uploads and multipart parts copy bounded input and calculate distinct linear and Glacier tree hashes. Multipart
  completion checks complete ordered part coverage without buffering the entire archive. Native page APIs retain sparse
  parts and nullable markers; bounded reconciliation detects duplicate extents and repeated markers. Lost publication
  receipts produce explicit unknown outcomes, while known IDs survive later validation or cleanup failure. Completion
  has no promised durable retry window.

  This native vault API does not fulfill S3 Glacier storage classes or create a synthetic filesystem. See the
  [Glacier guide](docs/provider/glacier.md) for complete examples, limits, checksum provenance, retrieval charges,
  recovery, and independent verification boundaries.
- [6a2ded5a](https://github.com/okikio/opfs/commit/6a2ded5af6cc31514b164a7e4980645a8e2411f4) Read Box file versions and
  use native part-based upload evidence. Signed download hops receive no OAuth or account context; pending commits
  remain distinct from validated final file receipts.

  ```ts
  import { BoxClient } from "@okikio/opfs/box";

  export async function preview(
    token: string,
    fileId: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal,
  ): Promise<string> {
    const files = new BoxClient({
      token: () => token,
      fetch,
      downloadOrigins: ["https://dl.boxcloud.com"],
    });
    const bytes = await files.read(fileId, { at: 0, length: 1024, signal });
    return new TextDecoder().decode(bytes);
  }
  ```

  See the [box guide](docs/provider/box.md) for finite limits, ownership, unsupported profiles and recovery.
- [b9a89a6d](https://github.com/okikio/opfs/commit/b9a89a6d9786d42c50bde32c69875432b8a9334b) Append binary Kafka records
  and read explicit offsets from one selected partition.

  The optional `@okikio/opfs/kafka` client keeps log semantics visible: reading does not remove a record, retention and
  compaction remain broker policy, and the application owns the position it saves. An application can use the native
  protocol without adding a broker SDK or projecting records into files.

  This complete example accepts the application's channel opener. The topic already exists, and the opener must connect
  to the selected broker, verify TLS and complete any SASL authentication before returning a fresh exclusive channel.

  ```ts
  import { KafkaClient } from "@okikio/opfs/kafka";
  import type { KafkaChannel, KafkaReceiptType } from "@okikio/opfs/kafka";

  export async function appendEvent(
    openChannel: (options: { readonly signal: AbortSignal }) => Promise<KafkaChannel>,
  ): Promise<KafkaReceiptType> {
    const client = new KafkaClient({
      openChannel,
      topic: "owned-events",
      partition: 0,
      brokerId: 1,
      maxBytes: 256 * 1024,
      maxRecords: 100,
    });
    return await client.append([
      {
        timestamp: 1700000000000n,
        key: null,
        value: new Uint8Array([0, 255, 13, 10]),
        headers: [
          { name: "tag", value: new Uint8Array([1]) },
          { name: "tag", value: null },
          { name: "tag", value: new Uint8Array() },
        ],
      },
    ]);
  }
  ```

  The client copies records and nested bytes before the first asynchronous step. Null and empty values remain distinct;
  header order and duplicate names are preserved. Offsets and timestamps remain bigint. Each operation acquires and
  retires its own channel, checks fixed API versions and observes the configured partition leader before its selected
  request. Advertised endpoints are metadata, never authority to connect or forward credentials.

  Keep the acknowledged `baseOffset`, `count` and native timestamp evidence. `KafkaOutcomeError` means Produce reached
  the writer without an admitted successful acknowledgment: reconcile using application IDs and log state before another
  append. A complete nonzero broker response is also conservatively unknown. `KafkaCompletionError.receipt` retains a
  known result after later cancellation or cleanup failed. There is no automatic retry, reconnect or exactly-once claim.

  Use `offset("earliest" | "latest")` and `fetch(offset)` to read independently. Fetch validates the entire admitted
  page before returning records or a cursor; compaction gaps and empty batches advance only through native batch
  boundaries. Policy overflow or an incomplete tail returns neither a record prefix nor an invented cursor. The
  application owns persisting the returned position and coordinating it with its own side effects.

  The first profile is one partition with uncompressed, nontransactional, non-idempotent magic-2 CreateTime batches;
  idempotent producer state, compressed records and LogAppendTime reads are explicitly refused. Native Java/candidate
  full-byte append/read comparisons passed in both directions on one plaintext broker; a second run included public
  metadata and earliest/latest offsets. Deno record/session controls passed separately. TLS/SASL, multiple brokers,
  allocation measurements and current release package/CI gates remain distinct evidence. This adds no consumer groups,
  filesystem driver or adapter. See the [guide](docs/provider/kafka.md) for complete reads, recovery diagrams, limits
  and proof boundaries.
- [e8015559](https://github.com/okikio/opfs/commit/e8015559c05a2e6ddb4931271fcdc4e19b14cb5b) Preview flat numeric
  Parquet columns without starting a SQL engine.

  ```ts
  import { openParquet } from "@okikio/opfs/dataset/parquet";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(file: Blob): Promise<void> {
    const dataset = await openParquet(createBlobSource(file), {
      maxFooterBytes: 8 * 1024 * 1024,
      maxPageBytes: 8 * 1024 * 1024,
      maxSourceBytes: 64 * 1024 * 1024,
      maxDecodedBytes: 64 * 1024 * 1024,
      maxOutputBytes: 16 * 1024 * 1024,
    });
    console.table(dataset.columns);
    const column = dataset.columns.find((column) => column.readable);
    if (!column) throw new Error("This file has no column supported by this preview profile.");

    const result = await dataset.read(column.id, {
      offset: 0,
      length: Math.min(10, dataset.rows),
    });
    for (let index = 0; index < result.values.length; index++) {
      console.log(result.validity[index] === 1 ? result.values[index] : null);
    }
    console.table(result.pages);
    console.log(result.work);
  }
  ```

  The optional reader indexes stable range sources and returns typed physical values with a separate null mask. It
  supports REQUIRED/OPTIONAL BOOLEAN, INT32, INT64, FLOAT and DOUBLE columns using PLAIN, uncompressed v1/v2 pages,
  including signed identity INT32/INT64 annotations. A selection reads and checks stored CRC32 values for the complete
  covering page bodies when present. Metadata remains unverified; unrelated pages are not checked, and header lookahead
  can fetch a bounded body prefix. Small output therefore does not guarantee small source work.

  The source remains caller-owned. Opening budgets and cancellation remain authoritative for later reads. Dictionary
  encoding, compression, nested records, encryption, logical conversions, SQL and writes remain separate capabilities.
  Pinned PyArrow and DuckDB fixtures retain complete original values and masks, including explicit unsupported
  dictionary and Snappy files. The [guide](docs/dataset/parquet.md) explains range costs, nulls, checksum scope and
  refusal behavior.
- [45cd34d5](https://github.com/okikio/opfs/commit/45cd34d560f684aa515fc39ba994dc77a6cf3444) Connect multiple
  same-origin tabs to one fixed OPFS mount through `@okikio/opfs/worker`. Each tab can read, write, and inspect files,
  then close its session without stopping other tabs. The worker detects abandoned sessions through a lease, so cleanup
  does not depend on a browser disconnect event. [Setup and limits](../docs/environments.md#sharedworker).
- [8015f791](https://github.com/okikio/opfs/commit/8015f791a7b0500b15157b8dbb85e672e61b71a9) Read and update native
  CouchDB attachments under explicit document revisions.

  ```ts
  import { createCouchdbClient } from "@okikio/opfs/couchdb";

  export async function replace(
    endpoint: string,
    authorization: string,
    document: string,
    attachment: string,
    bytes: Uint8Array,
  ) {
    const client = createCouchdbClient({
      endpoint,
      database: "documents",
      credentials: () => ({ authorization }),
    });
    const current = await client.document(document);
    const receipt = await client.put(document, attachment, bytes, { revision: current.revision });
    if (receipt.state !== "stored") throw new Error("Storage acknowledgement is still pending.");
    return receipt.revision;
  }
  ```

  A sibling attachment update advances the same document revision and can cause a conflict. The client does not refresh
  that revision or replay a mutation. Attachment MD5 ETags, document revisions and compressed/logical lengths stay
  separate. Streamed downloads require exact HTTP extents and caller consumption or cancellation. Missing mutation
  receipts retain reconciliation context; native conflicts retain their identity even when response cleanup also fails.

  Official CouchDB and Nano SDK fixtures compare complete bytes, literal Unicode IDs, ranges, authentication, conflicts
  and attachment removal. This does not qualify replication, historical retention or physical erasure. No SDK enters
  production. The [guide](docs/provider/couchdb.md) explains document ownership, bounds and recovery.
- [36b9bc3c](https://github.com/okikio/opfs/commit/36b9bc3c8be81580886253ad475a86325d75a82f) Preview CAB MSZIP members
  with exact DEFLATE framing and bounded prior-block dictionary replay.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openCab } from "@okikio/opfs/archive/cab";

  async function preview(file: Blob): Promise<Uint8Array | undefined> {
    const archive = await openCab(createBlobSource(file));
    const entry = archive.entries.find((entry) => archive.folders[entry.folderId]?.readable);
    if (!entry) return undefined;
    const result = await archive.read(entry.id, { length: Math.min(entry.size, 4096) });
    console.table(result.blocks);
    return result.bytes;
  }
  ```

  Late MSZIP ranges replay the required folder history, even with checksum verification disabled. Block evidence names
  history prerequisites separately from selected covering blocks, and only present matching parity checks contribute
  verified evidence. Local decoding admits exact packed termination, decoded size, Huffman trees and match distances
  without a runtime codec dependency. Opening cancellation and cumulative budgets remain active across reads. The
  [CAB guide](docs/archive/cab.md) explains work costs, finite CPU policies and independent producer/consumer limits.
  Quantum, LZX, spanning and reserved-area payload profiles remain unsupported.
- [7b3a1a23](https://github.com/okikio/opfs/commit/7b3a1a23ba42cade300e3afd6bda1f23183988cc) Preview stored LHA members
  with explicit header and complete-file CRC evidence.

  ```ts
  import { openLha } from "@okikio/opfs/archive/lha";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource) {
    const archive = await openLha(source);
    const member = archive.entries.find((entry) => entry.readable);
    if (!member) throw new Error("No supported stored file exists.");
    return await archive.read(member.id, { length: Math.min(1024, member.size) });
  }
  ```

  Header levels 0–2 and ordinary `-lh0-` files have bounded indexes, owned selected bytes and borrowed nested sources.
  The default selected read scans the complete member for CRC16; explicit unchecked partial reads retain pending
  integrity. Names remain inert, directory separators remain format-specific, and non-ASCII decoding requires caller
  policy. Native JLHA fixtures compare every original byte with JLHA, Lhasa, 7-Zip and libarchive, with a distinct
  native writer limit for level-0 names. Compressed methods, extraction, encryption and split volumes are unsupported.
  The [guide](docs/archive/lha.md) explains CRC scopes, limits, cancellation and nesting.
- [ab850dbc](https://github.com/okikio/opfs/commit/ab850dbc4d0df7100960d2e8b712c7c348d69b50) ### Shorter names, chosen
  from how each function is called

  These public names changed at 0.x, with no aliases. Each new name says what the call does; the import path already
  supplies the rest.

  | Entry point                                                           | Before                                    | After                           |
  | --------------------------------------------------------------------- | ----------------------------------------- | ------------------------------- |
  | `driver/s3`, `azure`, `gcs`, `r2`, `b2`, `swift`, `webdav`, `webhdfs` | `create<Backend>DriverFromClient(client)` | `create<Backend>Driver(client)` |
  | `source`                                                              | `budgetSource(source, budget)`            | `limitSource(source, budget)`   |
  | `dataset/zarr`                                                        | `createZarrObjectLedger()`                | `createZarrLedger()`            |
  | `driver/db0`                                                          | `getCreateTableSql(table)`                | `getTableSql(table)`            |
  | `_sigv4`                                                              | `signingKey(...)`                         | `deriveSigningKey(...)`         |

  #### Drivers now always take the client you made

  Each of the eight drivers had two constructors: one that built a client from options and owned it, and `…FromClient`,
  which borrowed a client. The options form is gone, along with its `<Backend>DriverOptionsType`. The adapters already
  took a client, so the driver now matches:

  ```ts
  // Before
  const driver = createS3Driver({ endpoint, bucket, region, credentials });

  // After
  const client = createS3Client({ endpoint, bucket, region, credentials });
  const driver = createS3Driver(client);
  ```

  The driver borrows the client. Closing the driver, or a filesystem built on it, leaves the client open, so you can
  keep using it for calls the filesystem does not model. For R2, pass the binding to
  `createR2Client(env.BUCKET,
  options)` first. WebDAV and WebHDFS still take their read limits as a second argument:
  `createWebdavDriver(client, { maxReadBytes })` and `createWebhdfsDriver(client, { maxBufferedReadBytes })`.

  #### Internal names

  `fromForeignError`, `getRuntimeCode`, `BaseHandle.sharesFileSystem` and two private stream helpers were renamed the
  same way. They are not part of the public API.
- [9c7da120](https://github.com/okikio/opfs/commit/9c7da12023b6f6cd3ef762f9df3de10b58b77c54) Read UPYUN file or folder
  metadata and stream a complete file through `@okikio/opfs/upyun`.

  ```ts
  import { openUpyunFile } from "@okikio/opfs/upyun";
  import type { UpyunOptionsType } from "@okikio/opfs/upyun";

  export async function download(url: string, options: UpyunOptionsType, destination: WritableStream<Uint8Array>) {
    const file = openUpyunFile(url, options);
    await (await file.download()).pipeTo(destination);
  }
  ```

  The application supplies the signer and Fetch transport. HEAD describes the path at the time of the request. A later
  download opens the current file, so the metadata and download can observe different revisions.
- [230fb247](https://github.com/okikio/opfs/commit/230fb247d2765f8d9751dfde3e7e26db2f80e6ac) Stage lakeFS objects and
  commit branch state through a native client, with separate publication receipts.

  ```ts
  import { LakefsClient } from "@okikio/opfs/lakefs";

  export async function save(
    endpoint: string,
    repository: string,
    branch: string,
    authorization: string,
    bytes: Uint8Array,
  ) {
    const client = new LakefsClient({ endpoint, repository, credentials: () => authorization });
    await client.put(branch, "note.bin", bytes, { ifNoneMatch: "*" });
    const receipt = await client.commit(branch, "Publish staged objects");
    return await client.read(receipt.id, "note.bin");
  }
  ```

  The caller must exclusively own the existing branch and fresh object name. A commit includes **all staged branch
  changes**, including other writers' work. Upload acknowledgement is not a commit; uncertain mutations retain operation
  context and must be reconciled before retry. The [guide](docs/provider/lakefs.md) explains native refs, bounded exact
  ranges, explicit credentials and commit-wide ownership. The pinned server accepts atomic create-only uploads, but
  contradicts its schema by refusing If-Match; the client rejects that unsupported condition before I/O. Genuine server
  and official CLI tests compare complete staged and committed bytes, including competing creates and reads after branch
  replacement. The server/CLI is test-only software under its recorded BSL terms; no SDK or copied server implementation
  enters the production graph. S3 gateway parity, merge, retention and general filesystem semantics are not implied.
- [98d74829](https://github.com/okikio/opfs/commit/98d7482917a1ff2b5275715fafbca2ab8b15966e) Preview ordinary
  uncompressed WIM images without restoring files or applying Windows metadata.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openWim } from "@okikio/opfs/archive/wim";

  async function preview(imageFile: Blob, subtle: SubtleCrypto): Promise<Uint8Array> {
    const archive = await openWim(createBlobSource(imageFile), { subtle });
    const image = await archive.image(1);
    const entry = image.entries.find((entry) => entry.path === "hello.txt");
    if (!entry) throw new Error("hello.txt is absent from image 1");
    return (await image.read(entry.id, { length: Math.min(entry.size, 64) })).bytes;
  }
  ```

  Metadata and selected resource SHA-1 verification are separate from whole-image validity. Default verified previews
  hash the complete selected resource within a finite policy; explicit pending reads can request just the chosen range.
  Compressed, split and solid variants, restoration and extra-stream file interpretation remain unsupported. See the
  [WIM guide](docs/archive/wim.md) for nested sources, cumulative budgets, parent cancellation and independent native
  fixtures.
- [96558769](https://github.com/okikio/opfs/commit/9655876988712f0e9d61d2b0855f60417bd4606f) Open native Kubo fanout-256
  UnixFS sharded directories through an explicit profile.

  ```ts
  import { openUnixfs } from "@okikio/opfs/content/unixfs";
  import type { UnixfsBlockReaderType } from "@okikio/opfs/content/unixfs";

  export async function directory(root: string, read: UnixfsBlockReaderType, subtle: SubtleCrypto) {
    const node = await openUnixfs(root, read, { subtle, hamtProfile: "kubo-fanout-256" });
    if (node.kind !== "hamt-directory") throw new Error("Expected a sharded directory");
    return await node.list();
  }
  ```

  Literal lookup acquires only the selected shard route. Explicit listing traverses bounded internal shards and verifies
  complete directory links without acquiring file targets. Parent cancellation and budgets remain authoritative; the
  Murmur routing hash is separate from SHA-256 block integrity. Genuine Kubo imports, reciprocal authored boundary
  graphs and independent original hash vectors exercise routing and refusal. The profile names native conventions that
  differ from the pinned draft; default admission still refuses HAMT. Listing does not prove descendant contents,
  availability or publisher identity. See the [guide](docs/content/unixfs.md) for selected-file reading and resource
  limits.
- [4aed40a5](https://github.com/okikio/opfs/commit/4aed40a525d303c9d49a9f75f1dadc1a7760d54a) Inspect explicitly selected
  public ArFS 0.15 metadata revisions and compose their file sources with archive previews.

  ```ts
  import { openArfs } from "@okikio/opfs/content/arfs";
  import type { ArfsDataInputType, ArfsInputType } from "@okikio/opfs/content/arfs";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(inventory: ArfsInputType, fileId: string, data: ArfsDataInputType) {
    const drive = await openArfs(inventory);
    const archive = await openZip(drive.file(fileId).source(data));
    return await archive.read(0);
  }
  ```

  Callers own revision selection, decoded tags, metadata provenance and explicit data acquisition. IDs and sizes are
  validated as assertions; the reader does not discover a gateway, follow pins, verify signatures, choose latest
  revisions or prove complete drive state. It preserves borrowed-source evidence, cumulative budgets and cancellation
  through selected reads. Numeric file authority is checked lexically before JSON conversion can round it. Independent
  offline ArDrive/Arweave SDK fixtures verify the selected public metadata framing, and independent Python ZIP bytes
  exercise composition. Locally signed, unsubmitted fixture transactions do not establish chain confirmation or
  production-reader authentication. Private metadata, older ArFS versions and publication remain separate profiles. The
  [guide](docs/content/arfs.md) explains source ownership, supplied-only listings and recovery boundaries.
- [8561b8d9](https://github.com/okikio/opfs/commit/8561b8d901b754ff3dd5b1f922aac9c7c3774b8b) Read selected ranges of a
  native Volcengine TOS object with a caller-owned signer and Fetch transport.

  ```ts
  import { openTosSource } from "@okikio/opfs/tos";
  import type { TosSourceOptionsType } from "@okikio/opfs/tos";

  export async function preview(url: string, options: TosSourceOptionsType) {
    const source = await openTosSource(url, options);
    return source.read(0, Math.min(source.size, 4096));
  }
  ```

  The signer receives the exact version selector, range, and revision condition. A response for another version or a
  different extent is refused before bytes reach the caller. This option covers native object reads.
- [920367d3](https://github.com/okikio/opfs/commit/920367d3b037b8740312c829737e78960088e757) Load the fastest kernels
  that a host can run with one call. `loadNative()` from `@okikio/opfs/native/load` tries the Node-API addon, then the
  Wasm module, then the TypeScript kernels. It never throws for a missing backend, and it records why it skipped each
  faster one:

  ```ts
  import { loadNative } from "@okikio/opfs/native/load";

  using loaded = await loadNative();
  console.log(loaded.backend); // "node", "wasm" or "pure"
  console.log(loaded.skipped); // [{ backend: "node", kind: "unavailable", reason: "Cannot find module …" }]
  ```

  The addon now ships on npm as `@okikio/opfs-native`. The loader package lists one prebuilt package per platform in
  `optionalDependencies`, so a package manager installs only the matching binary:

  | Platform             | Package                               |
  | -------------------- | ------------------------------------- |
  | Linux x64, glibc     | `@okikio/opfs-native-linux-x64-gnu`   |
  | Linux arm64, glibc   | `@okikio/opfs-native-linux-arm64-gnu` |
  | macOS, Apple silicon | `@okikio/opfs-native-darwin-arm64`    |
  | macOS, Intel         | `@okikio/opfs-native-darwin-x64`      |
  | Windows x64          | `@okikio/opfs-native-win32-x64-msvc`  |

  musl Linux and other platforms have no prebuilt addon yet; `loadNative()` uses the Wasm module there. Turn a backend
  off with `backends`, for example `loadNative({ backends: ["wasm"] })`.
- [93970447](https://github.com/okikio/opfs/commit/939704476584b0419a8e2977b4030f0f73ee8d23) Use native etcd byte keys
  and revision conditions without imposing a filesystem layout.

  ```ts
  import { createEtcdClient } from "@okikio/opfs/etcd";

  export async function replace(endpoint: string, token: string, name: string, bytes: Uint8Array) {
    const client = createEtcdClient({ endpoint, credentials: () => token });
    const key = new TextEncoder().encode(name);
    const current = await client.get(key);
    return current.entry === null ? await client.put(key, bytes, { create: true }) : await client.put(key, bytes, {
      modRevision: current.entry.modRevision,
      lease: "preserve",
    });
  }
  ```

  `applied:false` is a known native condition failure. The application decides whether to read again or choose another
  operation; the client does not retry a mutation with a refreshed revision. Replacements explicitly preserve or detach
  the current lease. Preserving a lease does not renew it, and a missing mutation receipt requires reconciliation.

  Native revisions and cluster/member IDs remain exact decimal strings. Prefix cursors select one historical revision
  and refuse a different cluster, but compaction can invalidate them. Values are bounded, materialized gateway bytes;
  there is no watch, lease acquisition, large-file streaming, record driver or filesystem projection.

  Official etcd/etcdctl fixtures compare complete binary values, conditional conflicts, lease choices and historical
  pages. A single-node fixture does not qualify replicated consensus, deployment availability or durability. The
  [guide](docs/provider/etcd.md) explains caller-owned credentials/transport, response cleanup, bounds and uncertain
  writes.
- [729b26e7](https://github.com/okikio/opfs/commit/729b26e7889c60fa2b54493de4336aaa6bd821e8) Read ordinary WIM
  XPRESS-Huffman chunks with bounded decode work and separate resource hashes.

  ```ts
  import { openWim } from "@okikio/opfs/archive/wim";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function preview(blob: Blob, subtle: SubtleCrypto): Promise<Uint8Array | undefined> {
    const archive = await openWim(createBlobSource(blob), { subtle });
    const image = await archive.image(1);
    const entry = image.entries.find((entry) => entry.type === "file");
    return entry ? (await image.read(entry.id, { length: Math.min(64, entry.size) })).bytes : undefined;
  }
  ```

  Ordinary 32 KiB XPRESS-Huffman resources now share the existing WIM index and whole-resource SHA-1 policy. Packed
  source bytes and decoded sizes remain distinct. A deferred range decodes complete selected chunks and leaves the
  resource hash pending; default verification decodes the full resource. Finite tables, chunks, CPU steps and
  materialized output remain explicit. The [guide](docs/archive/wim.md) explains the strict native writer termination
  profile and genuine wimlib/7-Zip full-byte evidence. This does not certify the whole image or add plain XPRESS, LZX,
  LZMS, solid or split images.
- [dcb346b9](https://github.com/okikio/opfs/commit/dcb346b95c902eb7e728c3216ca7fd5f960b64e4) Use native unencrypted
  Seafile libraries with API tokens isolated from data capability URLs.

  ```ts
  import { SeafileClient } from "@okikio/opfs/seafile";
  import type { SeafileClientOptionsType } from "@okikio/opfs/seafile";

  export async function save(options: SeafileClientOptionsType, bytes: Uint8Array) {
    const client = new SeafileClient(options);
    const receipt = await client.upload("/", "preview.bin", bytes);
    return { receipt, bytes: await client.read("/" + receipt.name) };
  }
  ```

  The caller owns the library, user token and separate origin/path grants for upload and download capabilities. Native
  collision handling can choose another file name; the receipt preserves it. Explicit replacement is unconditional and
  an uncertain upload is not safe to replay. Exact-range streams and bounded materialization retain cancellation and
  framing checks. Encrypted libraries are inspectable but refuse data operations; file IDs do not prove content hashes.
  The [guide](docs/provider/seafile.md) distinguishes protocol tests from native provider evidence and explains
  recovery.
- [a9258909](https://github.com/okikio/opfs/commit/a9258909c504788bbc98011e2895a279f8a42af0) Use native Supabase Storage
  REST files with explicit API, public and signed authority.

  ```ts
  import { SupabaseClient } from "@okikio/opfs/supabase";

  export async function read(endpoint: string, accessToken: string, key: string): Promise<Uint8Array> {
    const files = new SupabaseClient({
      endpoint,
      bucket: "notes",
      credentials: () => ({ accessToken }),
    });
    return await files.read(key, { access: "authenticated" });
  }
  ```

  Public and signed media never receive API credentials. List prefixes remain placeholders, offset pages are not
  snapshots, and deletion omissions remain unresolved under native RLS. Mutations without valid acknowledgments retain
  unknown outcomes. The [guide](docs/provider/supabase.md) covers bounded upload/read costs, explicit signed-origin
  grants and native version limits. Genuine Storage/PostgreSQL and the official test-only SDK verify complete bytes and
  permissions. This adds no production SDK, authentication discovery, filesystem, immutable source or resumable REST
  destination.
- [e72c8d87](https://github.com/okikio/opfs/commit/e72c8d87fa6e62005a56721976c003c7641d42f9) Decode explicit LZMA Alone,
  raw LZMA1 and raw LZMA2 streams with bounded dictionaries and incremental output.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { createLzmaDecoder } from "@okikio/opfs/codec/lzma";

  async function previewAlone(file: Blob): Promise<Uint8Array> {
    const decoder = createLzmaDecoder(createBlobSource(file), { format: "alone" });
    const reader = decoder.stream.getReader();
    try {
      const first = await reader.read();
      return first.done ? new Uint8Array() : first.value.slice(0, 4096);
    } finally {
      try {
        await reader.cancel();
      } finally {
        reader.releaseLock();
      }
      await decoder.finished;
    }
  }
  ```

  Early cancellation reports pending structural termination, and every profile reports no checksum or authentication.
  The pure codec owns finite dictionary/model/cursor storage, CPU work and source/output budgets. It does not yet parse
  7z or XZ framing, accept preset dictionaries or implement filters. See the [LZMA guide](docs/codec/lzma.md) for
  complete stream consumption, explicit raw properties, independent producer evidence and caller-owned
  scheduling/cancellation.
- [84f5edb8](https://github.com/okikio/opfs/commit/84f5edb853421b2de8beeccbbf2b97a663391d2f) Preview unencrypted
  EOS-required LZMA members directly or through the read-only ZIP filesystem.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";
  import { createZipAdapter } from "@okikio/opfs/view/zip";

  export async function preview(file: Blob, path: string) {
    const archive = await openZip(createBlobSource(file));
    const files = createFileSystem(createZipAdapter(archive, {
      maxOutputBytes: 1024,
      verify: false,
      lzma: { maxDictionaryBytes: 8 * 1024 ** 2, maxSteps: 128 * 1024 ** 2 },
      bzip: { maxMemoryBytes: 8 * 1024 ** 2 },
    }));
    try {
      return await files.readFile(path, { length: 1024 });
    } finally {
      await files.close();
    }
  }
  ```

  ZIP method 14 uses the existing project-owned raw LZMA1 kernel with explicit property framing and an EOS requirement.
  Codec termination provides structural evidence, while complete-member CRC remains a separate check. A prefix can
  require replay from the start. The view captures its BZip2/LZMA policies at construction and keeps the archive
  borrowed; its default remains full-member verification unless `verify: false` explicitly selects pending-check
  previews. Native Python and 7-Zip fixtures compare all original bytes; libarchive successes and its precise empty-LZMA
  refusals are recorded separately. Encryption and no-EOS method-14 variants remain unsupported. The
  [guide](docs/archive/zip/lzma.md) explains costs, cancellation, checksum scope and native limitations.
- [5141c1f0](https://github.com/okikio/opfs/commit/5141c1f0d3b1f15f0ba9496a59b1f7dc27675337) **Breaking:** the adapter,
  file driver and file backend method `createDir()` is now `mkdir()`, the same name as the `FileSystem` method that
  calls it. A custom adapter or backend must rename its method. The policy types of three entries now carry their
  owner's name: `NetlifyPolicyType`, `OrcPolicyType` and `ParquetPolicyType`.

  ```ts
  import type { Adapter } from "@okikio/opfs/adapter";

  /** Creates one directory through any adapter. */
  export async function folder(adapter: Adapter, path: string): Promise<void> {
    await adapter.mkdir(path);
  }
  ```
- [b34bc526](https://github.com/okikio/opfs/commit/b34bc526552736aa34f71dcb88230d713b8725a0) Use native PocketBase
  record-file fields with separate API and protected-file authority.

  ```ts
  import { PocketbaseClient } from "@okikio/opfs/pocketbase";

  export async function read(
    endpoint: string,
    authorization: string,
    recordId: string,
  ): Promise<Uint8Array | undefined> {
    const client = new PocketbaseClient({
      endpoint,
      collection: "documents",
      field: "files",
      credentials: () => authorization,
    });
    const record = await client.getRecord(recordId);
    const name = record.files[0];
    if (!name) return undefined;
    const token = await client.fileToken();
    return await client.read(record.id, name, { token });
  }
  ```

  Native record IDs, server-returned filenames and collection schemas remain distinct. Protected downloads receive only
  an explicit file token; the client never forwards ordinary API authorization to file requests. Bounded multipart
  uploads copy inputs before credentials, while missing mutation acknowledgments retain unknown outcomes. File-field
  removal and whole-record deletion preserve separate server permissions. The
  [PocketBase guide](docs/provider/pocketbase.md) teaches public and protected reads, append/replace meaning, finite
  budgets and recovery. A disposable official server and independent SDK verify complete bytes and access rules. This
  client supplies no immutable source, CAS, resumable upload or filesystem.
- [6d4d295d](https://github.com/okikio/opfs/commit/6d4d295d7d4d6d9d503a44cfd67396afdd1247e9) Upload native Nextcloud
  chunks with explicit session intent and publication receipts.

  ```ts
  import { NextcloudClient } from "@okikio/opfs/nextcloud";

  export async function upload(
    endpoint: string,
    user: string,
    authorization: string,
    sessionName: string,
    bytes: Uint8Array,
  ): Promise<void> {
    const client = new NextcloudClient({ endpoint, user, credentials: () => authorization });
    const session = await client.createUpload(sessionName, "note.bin", bytes.length);
    const parts = [];
    for (let at = 0, part = 1; at < bytes.length; at += session.chunkSize, part++) {
      parts.push(await client.putPart(session, part, bytes.subarray(at, at + session.chunkSize)));
    }
    await client.finishUpload(session, parts);
  }
  ```

  This example requires nonempty bytes and an exclusively caller-owned session name. Persisted descriptors contain
  intent; part acknowledgments do not prove current remote state. An uncertain final MOVE retains the descriptor and
  operation for explicit reconciliation. The [guide](docs/provider/nextcloud.md) explains create-only publication,
  finite copied chunks, authentication ownership and recovery. Genuine Nextcloud and independent SabreDAV verify
  complete assembled bytes, contention and aborted/missing chunks. Local-backend wire evidence does not establish
  multipart offload or remotely verified resumability. Generic file access remains the separate WebDAV client.
- [c2adb881](https://github.com/okikio/opfs/commit/c2adb881d72f181ae6752efdb150d28353d3886a) ### Open SQLite on hosts
  that do not have it

  `createSqliteDriver()` takes a connected SQLite database, but a browser, a Cloudflare Worker and some small runtimes
  have none to connect. `@okikio/opfs/sqlite` now opens one. You name the engines in your order, and it uses the first
  one that the host can start:

  ```ts
  import { getHostSqlite, openSqlite } from "@okikio/opfs/sqlite";
  import { createEmbeddedSqlite } from "@okikio/opfs/sqlite/embedded";

  using database = await openSqlite(":memory:", [getHostSqlite, createEmbeddedSqlite]);
  console.log(database.prepare("SELECT 40 + 2 AS answer").get()); // { answer: 42 }
  ```

  The package has SQLite 3.55.0 in these forms, and a bundle holds only the ones that you import:

  - a separate Wasm file, plain or with SIMD (`sqlite/wasm`)
  - text inside the bundle, as gzip (`sqlite/embedded`) or the smaller Brotli (`sqlite/brotli`)
  - plain JavaScript for hosts without WebAssembly (`sqlite/script`)
  - a Node-API addon and an FFI library, prebuilt in `@okikio/opfs-native` (`sqlite/load`)

  `@okikio/opfs-native` now also has packages for Alpine Linux and for Windows on Arm. `sqlite/cloudflare` adapts D1 and
  the database of a Durable Object.

  The Wasm and JavaScript engines keep a database in memory and refuse file paths. Use `save()` and `restore()` to keep
  one. The installed package grows by 5 MB.
- [96d41041](https://github.com/okikio/opfs/commit/96d41041d40ec51f545f4c409816d0cef0f7ba27) Read and publish Firebase
  Storage objects through explicitly supplied Firebase Rules authentication.

  ```ts
  import { FirebaseClient } from "@okikio/opfs/firebase";

  async function publish(bucket: string, idToken: string): Promise<string> {
    const client = new FirebaseClient({ bucket, credentials: () => ({ idToken }) });
    const bytes = new TextEncoder().encode("Firebase example");
    const receipt = await client.upload("notes/example.txt", bytes, { contentType: "text/plain" });
    return receipt.generation;
  }
  ```

  The native client keeps Firebase ID tokens and App Check separate from GCS IAM. Exact streamed reads, bounded
  delimiter pages, mutable metadata and multipart uploads preserve native service semantics. Resumable uploads
  distinguish received offsets, final session status and validated object metadata receipts; they do not pretend a final
  offset proves publication. The [Firebase guide](docs/provider/firebase.md) covers secret session ownership, complete
  resume examples and unknown-outcome recovery. Independent official SDK/Rules emulator tests prove the exercised flows,
  including a nonfinal chunk followed by status reconciliation and final publication; production IAM and App Check
  enforcement are separate.
- [383a19fc](https://github.com/okikio/opfs/commit/383a19fcc7035155d929da450f7bf00a64ab63a3) ### The bounded JSON parser
  moved to `@okikio/opfs/_json`

  `parseJson`, `readSafeInteger`, `readFiniteNumber` and `JsonLimitsType` moved from `@okikio/opfs/client/_json` to
  `@okikio/opfs/_json`. The parser was only for provider clients, but archive, content, crypto and dataset readers need
  the same rules, so it now sits beside `@okikio/opfs/_xml`. Change the import path; the names and behavior are the
  same:

  ```ts
  // Before
  import { parseJson } from "@okikio/opfs/client/_json";
  // After
  import { parseJson } from "@okikio/opfs/_json";

  const body = parseJson('{"size":42}', { label: "Example", maxLength: 1024 });
  ```
- [01179c3c](https://github.com/okikio/opfs/commit/01179c3c650b332eec82f659d84670f86ef8f130) Read a selected version of
  a native Alibaba Cloud OSS object through the new `@okikio/opfs/oss` subpath.

  ```ts
  import { openOssSource } from "@okikio/opfs/oss";
  import type { OssSourceOptionsType } from "@okikio/opfs/oss";

  export async function preview(url: string, options: OssSourceOptionsType) {
    const source = await openOssSource(url, options);
    return source.read(0, Math.min(source.size, 4096));
  }
  ```

  The application supplies the virtual-hosted URL, signer and Fetch transport. Each read checks the range and revision
  condition. Symbolic links are refused because their targets can change independently.
- [b6f45c61](https://github.com/okikio/opfs/commit/b6f45c615d90196283a356b7f6c13e35f89f450b) Preview bounded ISO9660
  primary and Joliet trees without mounts, with explicit parent-record compatibility.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openIso } from "@okikio/opfs/archive/iso";

  export async function preview(image: ArrayBuffer): Promise<Uint8Array | undefined> {
    const archive = await openIso(createBlobSource(new Blob([image])), {
      namespace: "joliet",
      maxEntries: 10000,
      maxDirectoryBytes: 1024 * 1024,
      maxSourceBytes: 2 * 1024 * 1024,
      maxRequests: 1024,
    });
    const file = archive.entries.find((entry) => entry.kind === "file" && entry.size > 0);
    if (!file) return undefined;
    const result = await archive.read(file.id, {
      offset: 0,
      length: Math.min(file.size, 4096),
      maxSourceBytes: 4096,
      maxDecodedBytes: 4096,
      maxOutputBytes: 4096,
      maxRequests: 1,
    });
    return result.bytes;
  }
  ```

  See the [iso guide](docs/archive/iso.md) for caller-owned resources, finite work and unsupported profiles.

### Patch changes

- [dad02b15](https://github.com/okikio/opfs/commit/dad02b153912608654779ad0903488b923b82e82) ### UnixFS and ArFS readers
  keep their methods on a prototype

  `openUnixfs()` and `openArfs()` used to return objects whose methods were closures, built again for every opened
  value. UnixFS also built a new closure object for every `open()` call, and ArFS for every file entity. They now return
  frozen instances of private classes, with the methods on the prototype and the state in private fields.

  The types, the export paths, the limits, the work counters and the errors do not change. One use changes: a method
  taken off a node, view or file, such as `const { read } = file`, now throws a `TypeError`. Bind it when you need a
  function value. UnixFS symlinks have no methods and stay plain frozen objects. The `ByteSource` values that `source()`
  returns are unchanged: their `read` still works without a receiver.

  ```ts
  import { openUnixfs } from "@okikio/opfs/content/unixfs";
  import type { UnixfsBlockReaderType } from "@okikio/opfs/content/unixfs";

  declare const rootCid: string; // The CID of a UnixFS file.
  declare const readBlock: UnixfsBlockReaderType; // Returns one block by CID, for example from an indexed CAR.
  const node = await openUnixfs(rootCid, readBlock, { subtle: crypto.subtle });
  if (node.kind === "file") {
    // Works.
    const first = await node.read({ length: 64 });

    // Now throws a TypeError, because `read` has no receiver.
    // const { read } = node;
    // await read();

    // Bind it if you need a function value.
    const read = node.read.bind(node);
  }
  ```

  The affected methods:

  | Reader                | Methods                    |
  | --------------------- | -------------------------- |
  | UnixFS file           | `read`, `verify`, `source` |
  | UnixFS directory      | `open`                     |
  | UnixFS HAMT directory | `open`, `list`             |
  | ArFS view             | `file`, `list`             |
  | ArFS file             | `read`, `source`           |
- [9fa9fb76](https://github.com/okikio/opfs/commit/9fa9fb7655817eedd1c384e432e4f87439c14356) Large modules are now
  folders. Each module keeps its export key, and its main file is `mod.ts` in a folder of the same name. The types and
  errors of a module are in `types.ts` and `error.ts` next to it, and the module exports them as before. Import paths
  through the package exports do not change.

  `@okikio/opfs/kafka` now exports `KafkaResultType`. This is the type of the `receipt` field of `KafkaOutcomeError`. It
  had no public name before.
- [affc9c32](https://github.com/okikio/opfs/commit/affc9c32cdacb0cadb4a87f0c10dac3f4f36c54e) Keep ZIP opening budgets
  and cancellation active for every later member read.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(file: Blob, signal: AbortSignal) {
    const archive = await openZip(createBlobSource(file), { signal, maxOutputBytes: 1024 });
    return await archive.read(0, { length: 16 });
  }
  ```

  Previously, later reads could omit the opening ledger or replace its signal and limits. The opened archive now
  captures source descriptors and callbacks before asynchronous work and retains opening authority. Per-read limits can
  narrow the remaining allowance, and additional ledgers compose without charging the same owner twice. This applies to
  STORED, DEFLATE, ZipCrypto and WinZip AES reads. Repeated previews must set a finite opening allowance for their total
  intended work; per-read defaults remain unchanged. `archive.work` remains the opening snapshot, while each result
  reports its own work. The [guide](docs/archive/README.md) explains cumulative budgets and transport accounting.
- [d5b3b70e](https://github.com/okikio/opfs/commit/d5b3b70e78e785d77cd687448c3144ac689c4ae3) ### CAB, 7z, LHA and ARJ
  readers keep their methods on a prototype

  `openCab()`, `openSeven()`, `openLha()` and `openArj()` used to return objects whose methods were closures, built
  again for every opened archive. They now return frozen instances of private classes, with the methods on the prototype
  and the state in private fields.

  The types and the `@okikio/opfs/archive/*` export paths do not change. One use changes: a method that you take off the
  archive loses its receiver and throws a `TypeError`. Call it on the archive, or bind it:

  ```ts
  import { openLha } from "@okikio/opfs/archive/lha";
  import { createBlobSource } from "@okikio/opfs/source";

  declare const file: Blob; // An LHA archive, for example from a file input.
  const archive = await openLha(createBlobSource(file), { allowUnverifiedSource: true });

  // Works.
  const bytes = (await archive.read(0)).bytes;

  // Now throws a TypeError, because `read` has no receiver.
  // const { read } = archive;
  // await read(0);

  // Bind it if you need a function value.
  const read = archive.read.bind(archive);
  ```

  The affected methods are `read` on all four archives and `member` on LHA and ARJ. A `ByteSource` from `member()` keeps
  working when its `read` is detached, as before.
- [96c2391b](https://github.com/okikio/opfs/commit/96c2391bea96064fad8e0115a9c7b0b8195320ec) Keep ZIP previews and
  header evidence independent of borrowed scratch buffers.

  ```ts
  import { openZip } from "@okikio/opfs/archive/zip";
  import type { ByteSource } from "@okikio/opfs/source";

  export async function preview(source: ByteSource) {
    const archive = await openZip(source);
    const member = archive.entries.find((entry) => entry.kind === "file");
    if (!member) throw new RangeError("ZIP has no file member.");
    const result = await archive.read(member.id, { length: Math.min(16, member.size) });
    await source.read(0, Math.min(1, source.size));
    return result.bytes;
  }
  ```

  A byte source can retain immutable logical contents while reusing the buffer returned by `read`. The ZIP reader
  previously kept local-header views across later source reads and could expose a borrowed STORED prefix. It now keeps
  fixed 30-byte headers and its bounded directory independent of those reads, and returns an owned selected interval.
  The caller still owns the source. Regressions reproduce scratch reuse with STORED, DEFLATE, ZipCrypto and WinZip AES,
  and a name callback that starts another source read. No checksum or authentication scope changes.
- [86b05ba7](https://github.com/okikio/opfs/commit/86b05ba7d03fe227d5f2da37d4813b36637fc59c) ### Parquet, ORC, netCDF,
  FITS and Zarr readers keep their methods on a prototype

  `openParquet()`, `openOrc()`, `openNetcdf()`, `openFits()` and `openZarr()` used to return objects whose methods were
  closures, built again for every opened file. They now return frozen instances of private classes, with the methods on
  the prototype and the state in private fields.

  The types and the export paths do not change. Two uses change:

  | Use                                                                | Before      | Now                                                 |
  | ------------------------------------------------------------------ | ----------- | --------------------------------------------------- |
  | A method taken off the dataset, such as `const { read } = dataset` | Worked      | Throws a `TypeError`; bind it                       |
  | Writing a property on a netCDF, FITS or Zarr result                | Was allowed | Throws in strict mode, because the result is frozen |

  Parquet and ORC results were already frozen. Bind a method when you need a function value:

  ```ts
  import { openParquet } from "@okikio/opfs/dataset/parquet";
  import { createBlobSource } from "@okikio/opfs/source";

  declare const file: Blob; // A Parquet file, for example from a file input.
  const dataset = await openParquet(createBlobSource(file), { allowUnverifiedSource: true });

  // Works.
  const first = await dataset.read(0);

  // Now throws a TypeError, because `read` has no receiver.
  // const { read } = dataset;
  // await read(0);

  // Bind it if you need a function value.
  const read = dataset.read.bind(dataset);
  ```

  The affected methods are `read` on all five readers and `verify` on FITS. Parquet and ORC now share one class that
  binds and deduplicates the caller ledgers; the ledger charges do not change.
- [7ba73a4a](https://github.com/okikio/opfs/commit/7ba73a4a6c02174870e1fe83018799a27e3810bb) ### QCOW2 and Cryptomator
  readers keep their methods on a prototype

  `openQcow2()` and `openCryptomator()` used to return objects whose methods were closures, built again for every opened
  value. Cryptomator also built a new closure object for every file that `vault.open()` returned. They now return frozen
  instances of private classes, with the methods on the prototype and the state in private fields.

  The types, the export paths, the limits, the work counters and the errors do not change. One use changes: a method
  taken off the object, such as `const { read } = image`, now throws a `TypeError`. Bind it when you need a function
  value.

  A Cryptomator plaintext file is also a `ByteSource`, so its `read` still works without a receiver. Only its
  `readVerified`, `verify` and `[Symbol.asyncDispose]` moved to the prototype. The `ByteSource` that `image.source()`
  returns is unchanged too.

  ```ts
  import { openQcow2 } from "@okikio/opfs/image/qcow2";
  import { createBlobSource } from "@okikio/opfs/source";

  declare const file: Blob; // A QCOW2 image, for example from a file input.
  const image = await openQcow2(createBlobSource(file), { allowUnverifiedSource: true });

  // Works.
  const first = await image.read({ offset: 0, length: 512 });

  // Now throws a TypeError, because `read` has no receiver.
  // const { read } = image;
  // await read({ offset: 0, length: 512 });

  // Bind it if you need a function value.
  const read = image.read.bind(image);
  ```

  The affected methods:

  | Reader                     | Methods                                                                 |
  | -------------------------- | ----------------------------------------------------------------------- |
  | QCOW2 image                | `map`, `read`, `source`                                                 |
  | Cryptomator vault          | `decryptName`, `open`, `[Symbol.asyncDispose]`                          |
  | Cryptomator plaintext file | `readVerified`, `verify`, `[Symbol.asyncDispose]` (`read` is unchanged) |
- [f85d9da5](https://github.com/okikio/opfs/commit/f85d9da55af6d160f27cb09fb9743d6e3388ced0) ### OCFL, BagIt and XAR
  readers keep their methods on a prototype

  `openOcfl()`, `openBagit()` and `openXar()` used to return objects whose methods were closures, built again for every
  opened value. They now return frozen instances of private classes, with the methods on the prototype and the state in
  private fields.

  The types, the export paths, the limits, the work counters and the errors do not change. Two uses change:

  | Use                                                         | Before      | Now                                                  |
  | ----------------------------------------------------------- | ----------- | ---------------------------------------------------- |
  | A method taken off a reader, such as `const { read } = bag` | Worked      | Throws a `TypeError`; bind it                        |
  | Writing a property on a BagIt bag                           | Was allowed | Throws in strict mode, because the bag is now frozen |

  The OCFL and XAR results were already frozen. The `ByteSource` values that `source()` returns are unchanged: their
  `read` still works without a receiver.

  Bind a method when you need a function value:

  ```ts
  import { openBagit } from "@okikio/opfs/archive/bagit";
  import type { BagitInputType } from "@okikio/opfs/archive/bagit";

  // Every file and directory of the bag: bagit.txt, the manifests and the payload under data/.
  declare const inventory: readonly BagitInputType[];
  const bag = await openBagit(inventory);

  // Works.
  const first = await bag.read("data/report.txt");

  // Now throws a TypeError, because `read` has no receiver.
  // const { read } = bag;
  // await read("data/report.txt");

  // Bind it if you need a function value.
  const read = bag.read.bind(bag);
  ```

  The affected methods:

  | Reader      | Methods                                                         |
  | ----------- | --------------------------------------------------------------- |
  | OCFL object | `entries`, `source`, `read`, `verifyContent`, `verifyInventory` |
  | BagIt bag   | `read`, `source`, `verify`                                      |
  | XAR archive | `read`, `source`                                                |
- [70e0671b](https://github.com/okikio/opfs/commit/70e0671b33192e42e683e8db94ac3e48ca6d975c) Document native ownCloud
  Infinite Scale reads and the create-only condition it does not enforce.

  ```ts
  import { createWebdavClient } from "@okikio/opfs/webdav";

  export async function preview(collection: string, authorization: string, account: string, path: string) {
    const client = createWebdavClient({
      endpoint: collection,
      namespace: account,
      headers: () => ({ authorization }),
    });
    const source = await client.openSource(path);
    return await source.read(0, Math.min(1024, source.size));
  }
  ```

  Pinned Infinite Scale 8.2.2 and independent rclone tests qualify complete bytes, selected ranges and listing through
  the existing WebDAV client. Native stale GET returns a changed ETag, which the client rejects before exposing bytes;
  stale conditional PUT returns 409 without changing the file. An existing-resource PUT with `If-None-Match: *` succeeds
  and actually overwrites it, so this profile does not qualify atomic creation. The read-only example does not imply an
  immutable filename or transaction. No new provider wrapper or dependency is added. The [guide](docs/provider/ocis.md)
  distinguishes native protocol constraints, cooperative facade semantics and untested operations.
- [2a3fcd41](https://github.com/okikio/opfs/commit/2a3fcd418bdf354635dfe530f045081aa9e30ccd) ### WIM and UDF readers
  keep their methods on a prototype

  `openWim()`, the image view from `wim.image()`, and `openUdf()` used to return objects whose methods were closures,
  built again for every opened file. They now return frozen instances of private classes. The methods are on the
  prototype, so all opened archives share one copy of each method, and the state is in private fields. This is the same
  design as `openMime()` and `createB2Client()` in the previous release.

  The types do not change. One use changes: a method that you take off the object loses its receiver and throws a
  `TypeError`. Call methods on the object, or bind them:

  ```ts
  import { openUdf } from "@okikio/opfs/archive/udf";
  import { createBlobSource } from "@okikio/opfs/source";

  declare const file: Blob; // A UDF image, for example from a file input.
  const archive = await openUdf(createBlobSource(file), { allowUnverifiedSource: true });

  // Works: the method is called on the archive.
  const first = await archive.read(0);

  // Before this release this also worked. Now `read` has no receiver and throws a TypeError.
  // const { read } = archive;
  // await read(0);

  // If you need a function value, bind it.
  const read = archive.read.bind(archive);
  ```

  The same applies to `read`, `source` and `image` on a WIM archive, `read` and `source` on a WIM image view, and `read`
  and `member` on a UDF archive.

  Memory: one opened WIM archive with one image view now holds about 6.8 KB of heap instead of 7.8 KB (Deno 2.9, the
  XPRESS test image, 2,000 open archives kept alive). Open, index and read time did not change beyond run-to-run noise.
- [945cc6c2](https://github.com/okikio/opfs/commit/945cc6c2a43ef000be235f6e9fb9db9852bf99bd) ### One copy of each check,
  so a fix lands once

  Many provider clients and format readers carried their own copy of the same small helpers. A bug fixed in one copy
  stayed in the others. They now share one implementation each:

  | Helper                                               | Entry point       | Replaced copies                                |
  | ---------------------------------------------------- | ----------------- | ---------------------------------------------- |
  | `parseJson(text, limits)`                            | `_json`           | 13 bounded JSON lexers in provider clients     |
  | `exactLength(body, length, options)`                 | `_body`           | 12 exact-length response wrappers              |
  | `assertInteger`, `checkInteger`, `resolveLimit`      | `_check`          | about 60 integer and limit checks              |
  | `assertAtMost`, `toSafeInteger`, `createChildLedger` | `archive/_budget` | 30 archive and dataset limit and 64-bit checks |
  | `raceAbort(promise, signal)`                         | `_abort`          | 7 socket clients                               |
  | `encodeText(value)`                                  | `_bytes`          | 2 protocol clients                             |

  What you can observe:

  - **Error messages are more uniform.** A bad integer now reads, for example,
    `Box part size must be an integer from
    0 to 10000.` instead of `Invalid Box part size.`. The error class is
    unchanged (`RangeError`), except in the private Arrow framing and FlatBuffers modules, which threw `TypeError` for
    out-of-range caller numbers and now throw `RangeError` like the rest of the package.
  - **A 64-bit field past 2^53 - 1** in an Arrow, ORC or Parquet file is now `unsupported-profile` rather than
    `invalid-archive`: the file can be valid, the reader just cannot address it exactly. A negative value stays
    `invalid-archive`.
  - **Dataset limit options** (HDF5, Shapefile, GeoTIFF, MCAP, Zarr) above their hard ceiling now throw `RangeError`,
    like the provider clients, rather than `budget-exceeded`: the option is wrong before any work starts.
  - **JSON responses** from Firebase, Git LFS, PocketBase, Supabase and Yandex Disk are now parsed into objects without
    a prototype, as the other eight clients already were, and object keys count toward the token limit.
  - **Exact-length bodies** now count consecutive empty chunks for the no-progress check in every client, and never
    cancel a source a second time after its read already failed.
- [5bdaf0f8](https://github.com/okikio/opfs/commit/5bdaf0f84053926b1942f56e6bf3923a03b9e74a) ### The B2 client and the
  MIME archive keep their methods on a prototype

  `createB2Client()` and `openMime()` used to return an object whose methods were closures, built again for every client
  and every opened message. They now return an instance of a private class. The methods are on the prototype, so two
  clients share one copy of each method, and the state is in private fields. This follows the design of the other
  provider clients, such as `createGcsClient()` and `createAzureClient()`.

  The types do not change: `createB2Client()` still returns `B2Client` and `openMime()` still returns a frozen
  `MimeArchive`. One use changes. A method that you take off the object loses its receiver, so call methods on the
  object:

  ```ts
  import { openMime } from "@okikio/opfs/archive/mime";
  import { createBlobSource } from "@okikio/opfs/source";

  const message = "Content-Type: text/plain\r\n\r\nhello";
  const source = createBlobSource(new Blob([message]));

  const archive = await openMime(source, { allowUnverifiedSource: true });
  // Works: the method is called on the archive.
  const first = await archive.read(0);

  // Before this release this also worked. Now `read` has no receiver and throws a TypeError.
  // const { read } = archive;
  // await read(0);

  // If you need a function value, bind it.
  const read = archive.read.bind(archive);
  ```

  The B2 client calls the borrowed `fetch` without a receiver, as before, so a browser's `fetch` does not throw "Illegal
  invocation".
- [3cd2957e](https://github.com/okikio/opfs/commit/3cd2957e0c7c5b31abd652f181648c61b8aa53ec) ### MCAP, GeoTIFF, HDF5 and
  Shapefile readers keep their methods on a prototype

  `openMcap()`, `openGeotiff()`, `openHdf5()` and `openShapefile()` used to return objects whose methods were closures,
  built again for every opened file. HDF5 also built a second closure object for every `dataset()` call. They now return
  frozen instances of private classes, with the methods on the prototype and the state in private fields.

  The types, the export paths, the limits, the work counters and the errors do not change. One use changes:

  | Use                                                                    | Before | Now                           |
  | ---------------------------------------------------------------------- | ------ | ----------------------------- |
  | A method taken off the reader, such as `const { read } = recording`    | Worked | Throws a `TypeError`; bind it |
  | A method taken off an HDF5 dataset, such as `const { read } = dataset` | Worked | Throws a `TypeError`; bind it |

  The results were already frozen, so property writes still fail as before. The `ByteSource` objects that `source()` and
  `attachmentSource()` return are unchanged: their `read` still works without a receiver.

  Bind a method when you need a function value:

  ```ts
  import { openHdf5 } from "@okikio/opfs/dataset/hdf5";
  import { createBlobSource } from "@okikio/opfs/source";

  declare const file: Blob; // A classic HDF5 file, for example from a file input.
  const hdf5 = await openHdf5(createBlobSource(file), { profile: "classic-contiguous", allowUnverifiedSource: true });
  const dataset = await hdf5.dataset("temperature");

  // Works.
  const first = await dataset.read({ count: 16 });

  // Now throws a TypeError, because `read` has no receiver.
  // const { read } = dataset;
  // await read();

  // Bind it if you need a function value.
  const read = dataset.read.bind(dataset);
  ```

  The affected methods:

  | Reader          | Methods                                                                      |
  | --------------- | ---------------------------------------------------------------------------- |
  | MCAP recording  | `messages`, `read`, `readAttachment`, `source`, `attachmentSource`, `verify` |
  | GeoTIFF raster  | `plan`, `read`, `source`                                                     |
  | HDF5 file       | `list`, `dataset`                                                            |
  | HDF5 dataset    | `read`, `source`                                                             |
  | Shapefile layer | `features`, `read`, `attributes`, `source`                                   |
- [cd996c6c](https://github.com/okikio/opfs/commit/cd996c6c19fbda9a6303a8626eb409615bdc9d46) Document Deno file
  ownership and keep the native declaration graph complete.

  The native driver keeps finite range reads, stream writes, queued positional sessions and synchronous access under
  separate resource owners. Existing imports continue to use `@okikio/opfs/driver/deno`.

  The npm build now follows the emitted local declaration imports and re-exports before attaching the official Deno type
  reference. Missing declaration files fail the build. Installed consumer checks cover the range, writable and
  synchronous constructors and the stream writer while keeping Deno globals out of portable consumers.

  The host guide explains which constructors take ownership of an open file, which operation borrows it, and how
  cancellation or close retires it.
- [7e1fa59d](https://github.com/okikio/opfs/commit/7e1fa59d63dfec318237df3b77bb416b72c0b1b4) Follow complete examples
  for a custom record backend, canceled archive previews and persisted upload continuation.

  The guides now show the backend before its driver and adapter, pass cancellation through each preview operation, and
  inject Fetch into remote-source examples. The transfer guide includes separate start and continue functions, explains
  who owns atomic checkpoint storage, and retains a newly created session when the initial save fails.

  The documentation task runs eleven exact guide examples against bounded local fixtures. A separate strict check checks
  the same extracted code, so example types and behavior are both maintained. Local continuation checks use separate
  invocations in one process; they do not prove crash durability or live service behavior.
- [eaf739a7](https://github.com/okikio/opfs/commit/eaf739a7ac8f069e3330cb385b7acc2dee276c71) ### Stop provider control
  responses that make no bounded progress

  S3, Azure, GCS and other clients that use the shared control-text reader now refuse a response after 65,536 read
  attempts or more than 16 consecutive empty chunks. Read attempts include empty chunks, failed reads and the final EOF
  check. A nonempty chunk resets the consecutive-empty allowance. The existing 8 MiB control-text ceiling still applies.
  These are implementation safety limits for XML, JSON and error text, separate from streamed file payloads.

  Previously a custom Fetch response could keep producing empty chunks without reaching the byte ceiling. That could
  consume unbounded read work and keep timer-based cancellation from running. The reader now reports a RangeError,
  awaits cancellation of its still-readable source, and releases its reader lock. If source cancellation or lock release
  also fails, the operation retains those independent failures alongside the original budget failure.

  An otherwise valid control response can be refused when it is excessively fragmented. For example, 65,535 one-byte
  chunks plus EOF fit the read allowance; 65,536 one-byte chunks leave no attempt for EOF and are refused. Header-only
  acknowledgements continue to cancel unused bodies without reading them. Successful file GET streams and raw request
  responses retain their existing caller-owned lifetime. A custom transport must still settle its cancellation hook;
  these limits do not impose a separate cleanup timeout or authorize replaying a mutation.
- [207d78fb](https://github.com/okikio/opfs/commit/207d78fb452cc3192f360fe6e291e83f545bdf5a) Fix wrong bytes in OPFS
  files on WebKit when the data is a view into part of a larger buffer. WebKit 27.2 (the build in Playwright 1.65.1)
  writes such a view from the start of its buffer instead of from the view's own offset. Before this release, an OPFS
  write of `subarray()` output, or of any view with a nonzero `byteOffset`, could store the wrong bytes in Safari
  without an error.

  ```ts
  import { createOpfsDriver } from "@okikio/opfs/driver/opfs";

  const driver = createOpfsDriver(await navigator.storage.getDirectory());
  const packet = Uint8Array.of(99, 4, 5, 99);
  await driver.writeFile("/payload.bin", packet.subarray(1, 3), { mode: "replace" });
  console.log(await driver.readFile("/payload.bin"));
  // Before, on WebKit: Uint8Array [99, 4]
  // Now, everywhere:   Uint8Array [4, 5]
  ```

  The OPFS driver now copies a view that does not cover its whole buffer before it reaches the native writable stream.
  This applies to `writeFile`, `writeStream` and positional writes through `openWritableFile`. The copy costs one pass
  over the written bytes, and only for partial views; a `Uint8Array` that owns its whole buffer is still passed without
  a copy, on every engine.

  `openSyncFile` returns the browser's own `FileSystemSyncAccessHandle`, and the library does not mediate its writes.
  This release does not change that handle and has not measured its behavior on WebKit.
- [01d7442e](https://github.com/okikio/opfs/commit/01d7442e5aa65ad0f9ba1795a8bbcf78e8400817) Every public symbol now has
  TSDoc, so each page on JSR describes each field and option. `mise run check:docs` now checks every export entry, not
  only the root entry.

  Some public types referred to schemas and types that had no public name. These now have names and are exported, so
  your editor and JSR can show them:

  | Export key                    | New names                                                                             |
  | ----------------------------- | ------------------------------------------------------------------------------------- |
  | `@okikio/opfs/glacier`        | `GlacierHashSchema`, `GlacierIdSchema`, `GlacierMarkerSchema`, `GlacierSizeSchema`    |
  | `@okikio/opfs/redis`          | `RedisPersistSchema`, `RedisKeepSchema`, `RedisRelativeSchema`, `RedisAbsoluteSchema` |
  | `@okikio/opfs/memcached`      | `MemcachedRelativeSchema`, `MemcachedAbsoluteSchema`                                  |
  | `@okikio/opfs/archive/ocfl`   | `OcflInventorySchema`, `OcflVersionSchema`, `OcflUserSchema`                          |
  | `@okikio/opfs/plan`           | `ResolvedPlanInputType` and the read, write, copy and move forms                      |
  | `@okikio/opfs/content/unixfs` | `UnixfsBaseType`                                                                      |
  | `@okikio/opfs/client/request` | `RequestAttemptType`                                                                  |

  For example, you can now check one Redis expiry form by itself:

  ```ts
  import { RedisRelativeSchema } from "@okikio/opfs/redis";

  RedisRelativeSchema.parse({ kind: "relative", milliseconds: 60_000 });
  ```

  No behavior changes. Public types that come from Zod, such as `ZodObject`, stay Zod types.

## 0.2.0-beta — 2026-12-18

### Minor changes

- [1e2bfa97](https://github.com/okikio/opfs/commit/1e2bfa97c255182da951b5a4c5376f898ce67221) ### Access OneDrive files
  through native IDs and upload capabilities

  The optional onedrive subpath addresses an explicitly selected drive through Microsoft Graph IDs. It keeps Graph OAuth
  separate from preauthenticated download and upload URLs.

  ```ts
  import { OnedriveClient } from "@okikio/opfs/onedrive";

  const files = new OnedriveClient({
    driveId: "replace-with-your-drive-id",
    token: () => "replace-with-your-Graph-OAuth-token",
    // Exact deployment origins, obtained from your trusted tenant configuration.
    // These are examples; do not copy them as a general Microsoft host allowlist.
    downloadOrigins: ["https://contoso.sharepoint.com"],
    uploadOrigins: ["https://contoso.sharepoint.com"],
  });
  const bytes = new TextEncoder().encode("hello");
  const upload = await files.createUpload({
    size: bytes.length,
    target: { kind: "create", parentId: "replace-with-a-parent-item-id", name: "hello.txt", conflict: "fail" },
  });
  const result = await files.writeUpload(upload, 0, bytes);
  if (!result.complete) throw new Error("Upload is staged; inspect its missing ranges before continuing.");
  const stream = await files.download(result.item.id, { at: 0, length: 5 });
  console.log(await new Response(stream).text()); // hello
  await files.trash(result.item.id); // Graph DELETE recycles this item; it does not permanently erase it.
  ```

  Exact origin allowlists and manual redirects guard capability requests. Native upload status retains partial and
  possibly sparse missing ranges; it is not a contiguous transfer checkpoint. Lost final receipts remain unknown.
  Authored protocol fixtures do not establish live Graph behavior; filesystem projection and immutable sources are not
  claimed.

  See [the complete profile and limits guide](docs/onedrive.md).
- [4d889fc9](https://github.com/okikio/opfs/commit/4d889fc9803e96a32192d69e95391fd72bb6b7ae) ### Resume acknowledged
  uploads through explicit checkpoints

  New optional `gcs`, `driver/gcs` and `adapter/gcs` subpaths implement Google Cloud Storage JSON operations and
  generation-aware filesystem access. `tus` implements core known-length tus 1.0 uploads. `transfer` reconciles a
  durable checkpoint with provider state, copies bounded source chunks and reports completion only after final
  publication is confirmed. The application owns authentication, exclusive session use and atomic checkpoint
  persistence.

  See the GCS and transfer guides for complete examples, server requirements and recovery limits. Encrypted-write
  restart and durable S3 multipart/Azure block recovery are not added by these exports. GCS emulator tests do not
  establish production credentials, IAM, CORS or durability behavior.
- [b8e39f28](https://github.com/okikio/opfs/commit/b8e39f28c9d6ae9f29b616eff678a55e8e9a96c5) Read and write native SFTP
  v3 handles over explicit subsystem channels

  The native packet client uses an explicitly acquired SSH subsystem channel. Applications own SSH host-key validation
  and authentication, while the client owns bounded requests and server handles; acknowledged writes do not imply atomic
  or durable publication.

  ```ts
  import { openSftpClient } from "@okikio/opfs/sftp";
  import type { SftpOptionsType, SftpReadType } from "@okikio/opfs/sftp";

  export async function preview(
    openChannel: SftpOptionsType["openChannel"],
    path: string,
    signal: AbortSignal,
  ): Promise<SftpReadType> {
    const files = await openSftpClient({ openChannel, signal, timeoutMs: 15_000 });
    const primary: unknown[] = [];
    try {
      const file = await files.openFile(path);
      const result = await file.read(0, 4096);
      await file.close();
      return result;
    } catch (reason) {
      primary.push(reason);
      throw reason;
    } finally {
      try {
        await files.close();
      } catch (cleanup) {
        if (primary.length) throw new AggregateError([...primary, cleanup], "Preview and channel cleanup failed.");
        throw cleanup;
      }
    }
  }
  ```

  See [the capability guide](../docs/sftp.md) for work limits, resource ownership, evidence and unsupported profiles.
- [4c48cccc](https://github.com/okikio/opfs/commit/4c48cccc9f7135ce48e51fcc05010077a61dfd58) ### Stream compressed TAR
  members without collecting an archive

  The optional `archive/compress` subpath exposes native Web compression/decompression streams with explicit producer,
  decoded-byte and delivered-output budgets. `createCompressedTar()` connects the TAR/PAX writer directly to a codec;
  `readCompressedTar()` visits members sequentially and drains past TAR end blocks to validate the compression footer.
  See [the complete streaming example](docs/compression.md) for separate TAR/codec policies and early preview.

  ```ts
  import { createCompressedTar, readCompressedTar } from "@okikio/opfs/archive/compress";

  const gzip = createCompressedTar([
    { name: "hello.txt", size: 5, body: new Blob(["hello"]).stream() },
  ], "gzip");
  const result = await readCompressedTar(gzip, "gzip", async (entry, body) => {
    const decoder = new TextDecoder();
    for await (const bytes of body) console.log(entry.name, decoder.decode(bytes, { stream: true }));
    console.log(decoder.decode());
  });
  console.log(result.compression.integrity); // gzip-crc32
  ```

  An early visitor stop cancels the stream and leaves the checksum pending. Successful gzip/zlib traversal checks CRC32
  and size, or Adler32, independently of the native decoder. These are checksums, not authentication. Raw DEFLATE has no
  checksum, and Deno 2.9.8's decoder can accept a truncated final block; raw EOF therefore reports integrity `none`.
  Callers needing complete raw data must verify a trusted expected length/hash. Native codec allocation and CPU remain
  opaque even though the wrapper bounds admitted work and output. This adds no random access or compression restart
  state.

  Independent Python gzip/zlib and tarfile consumers exercise the writer output. Native Node, Deno and Bun tests cover
  malformed/truncated input, cancellation, slow consumers and owned reader release. The benchmark compares a native
  codec baseline with the wrapper's policy/checksum costs; timings are workload observations, not a general speed claim.
- [7f726701](https://github.com/okikio/opfs/commit/7f72670114d0bfb3bef156c81e4bda6c56b4f048) ### Read content-addressed
  blocks with an explicit trust choice

  The optional `content/cid`, `content/car` and `ipfs` subpaths parse bounded content identifiers, index CAR v1 blocks
  and verify complete SHA2-256 blocks before exposing verified byte snapshots. A gateway-trusted UnixFS representation
  stays explicitly distinct from a verified raw block. Listing CAR sections leaves their integrity unchecked until they
  are read and hashed; declared roots do not establish that the complete DAG is present.

  ```ts
  import { parseCid, verifyBlock } from "@okikio/opfs/content/cid";

  const cid = parseCid("f015512202cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824");
  await verifyBlock(cid.id, new TextEncoder().encode("hello"));
  console.log(cid.id); // Canonical CIDv1 base32; mismatched block bytes reject.
  ```

  See [the complete IPFS example](docs/ipfs.md) for trust choices, cancellation and byte budgets. An unchanged official
  IPLD producer fixture establishes the exercised CAR interoperability; HTTP fixtures establish message handling. These
  exports do not add UnixFS reconstruction, mutable-name resolution, pinning, payment or a filesystem projection.
- [109502ac](https://github.com/okikio/opfs/commit/109502ac5fa09fb6677b8921ad86640ed14a3d91) ### Upload and read Google
  Drive stored files by ID

  The optional drive subpath borrows per-request OAuth acquisition and exposes bounded pages, stored-file ranges and
  fixed-size resumable sessions. Duplicate names retain distinct native IDs.

  ```ts
  import { DriveClient } from "@okikio/opfs/drive";

  // Your application obtains and refreshes this OAuth token. No ambient credentials are read.
  const accessToken = "replace-with-an-OAuth-access-token";
  const drive = new DriveClient({ token: () => accessToken });
  const bytes = new TextEncoder().encode("hello");
  const upload = await drive.createUpload({ name: "hello.txt", mimeType: "text/plain", size: bytes.length });
  const result = await drive.writeUpload(upload, 0, bytes);
  if (!result.complete) throw new Error("Upload is incomplete; query its session before continuing.");

  // The receipt's ID identifies this creation even if another hello.txt already exists.
  const stream = await drive.download(result.file.id, { at: 0, length: 5 });
  console.log(await new Response(stream).text()); // hello
  await drive.trash(result.file.id); // Reversible: drive.update(id, { trashed: false }).
  // drive.remove(id) is a separate permanent deletion, including native folder deletion semantics.
  ```

  Session receipts distinguish acknowledged bytes from validated final publication. Workspace export, filesystem path
  projection and immutable-source identity remain unsupported. Authored protocol fixtures establish message handling,
  not live Drive conformance.

  See [the complete usage and limits guide](docs/drive.md).
- [a7781228](https://github.com/okikio/opfs/commit/a7781228b1a79a05edf446b0dba7fcb3bfc9648e) ### Continue a multipart S3
  upload after process loss

  The optional `transfer/s3` subpath creates and reopens explicit persisted sessions for the existing native S3 client.
  `ListParts` reconciles retained part extents before another write. Completion remains separate from staging every
  byte: a lost final acknowledgment can be attributed through a unique caller-owned metadata marker and exact object
  size. The application must serialize all writers to the key, keep its replay source immutable, never reuse/copy the
  marker and publish session/checkpoint records atomically.

  See [the complete start/restart example](docs/s3-transfer.md) for persistence ownership, cancellation, remote cleanup
  and unknown creation receipts. Parts default to 8 MiB, with a 5–64 MiB implementation range and 10,000-part ceiling.
  Empty objects continue to use ordinary `put()`. A checkpoint identity is not a URL to fetch. Native client
  `listParts()` remains independently useful for explicit provider inspection.

  ```ts
  import type { S3ClientType } from "@okikio/opfs/s3";
  import type { ByteSourceType } from "@okikio/opfs/source";
  import { createS3Session, createS3UploadDestination } from "@okikio/opfs/transfer/s3";
  import { createTransferCheckpoint, resumeTransfer } from "@okikio/opfs/transfer";

  export async function copy(client: S3ClientType, source: ByteSourceType, token: string) {
    const session = await createS3Session(client, { key: "report.bin", size: source.size, token });
    const destination = createS3UploadDestination(client, session);
    let checkpoint = createTransferCheckpoint(source, destination);
    // In-memory illustration only: durably save session and checkpoint before promising process recovery.
    return await resumeTransfer({
      source,
      destination,
      checkpoint,
      chunkBytes: session.partBytes,
      save: async (value) => {
        checkpoint = value;
      },
    });
  }
  ```

  Tests kill separate Node processes after acknowledged part and final publication, reopen saved state and compare the
  published bytes with the AWS SDK against disposable SeaweedFS. This is compatible-server recovery evidence, not proof
  of AWS IAM, production durability, encryption policy or competing writer safety. The client and source remain
  borrowed.
- [7fb6b03f](https://github.com/okikio/opfs/commit/7fb6b03f57eabc140eca8c3e6de8712180b4f233) Read logical version states
  from an explicit OCFL1.1 object inventory and verify exact selected content. Inventory and content fixity remain
  separate from supplied-file coverage and authenticity.

  ```ts
  import { openOcfl } from "@okikio/opfs/archive/ocfl";
  import { createBlobSource } from "@okikio/opfs/source";

  export async function inspectObject(subtle: Pick<SubtleCrypto, "digest">) {
    const encoder = new TextEncoder();
    const content = encoder.encode("preserved\n");
    const digest = async (bytes: Uint8Array) =>
      Array.from(
        new Uint8Array(await subtle.digest("SHA-256", new Uint8Array(bytes).buffer)),
        (byte) => byte.toString(16).padStart(2, "0"),
      ).join("");
    const checksum = await digest(content);
    const inventory = encoder.encode(JSON.stringify({
      id: "urn:example:preserved",
      type: "https://ocfl.io/1.1/spec/#inventory",
      digestAlgorithm: "sha256",
      head: "v1",
      manifest: { [checksum]: ["v1/content/note.txt"] },
      versions: {
        v1: { created: "2026-01-01T00:00:00Z", state: { [checksum]: ["notes/readme.txt"] } },
      },
    }));
    const file = (path: string, bytes: Uint8Array) => ({
      path,
      source: createBlobSource(new Blob([new Uint8Array(bytes).buffer])),
    });
    const view = await openOcfl([
      file("0=ocfl_object_1.1", encoder.encode("ocfl_object_1.1\n")),
      file("inventory.json", inventory),
      file("inventory.json.sha256", encoder.encode(`${await digest(inventory)} inventory.json\n`)),
      file("v1/inventory.json", inventory),
      file("v1/content/note.txt", content),
    ]);
    const entry = view.entries("v1")[0]!;
    const inventoryEvidence = await view.verifyInventory({ subtle });
    const contentEvidence = await view.verifyContent("v1", entry.path, { subtle });
    const preview = await view.read("v1", entry.path);
    return { entry, inventoryEvidence, contentEvidence, preview, coverage: view.coverage };
  }
  ```

  See the [ocfl guide](../docs/ocfl.md) for ownership, finite limits, unsupported profiles and recovery.
- [3cab2fdc](https://github.com/okikio/opfs/commit/3cab2fdcef92d4fe683a7b342392ae66cdcce8e4) Preview explicitly selected
  LF-native mailbox dialects

  MBOX indexing keeps raw trailing bytes and requires a chosen dialect. Selected message sources expose bounded
  LF-to-CRLF preview conversion and explicit quote/trailing policies; they never claim recovery of original signed
  bytes.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openMbox } from "@okikio/opfs/archive/mbox";
  import { openMime } from "@okikio/opfs/archive/mime";

  export async function previewAttachment(mailbox: Blob) {
    const box = await openMbox(createBlobSource(mailbox), { dialect: "mboxrd" });
    // This producer is known to append exactly one mailbox-owned blank line.
    const message = await box.openMessage(0, { trailing: "remove-one" });
    const mime = await openMime(message.source);
    const attachment = mime.entries.find((entry) => entry.filename !== undefined);
    if (!attachment) return undefined;
    return { filename: attachment.filename, preview: await mime.prefix(attachment.id, 4096) };
  }
  ```

  See [the capability guide](../docs/mbox.md) for ownership, work limits, recovery and independent interoperability
  evidence.
- [75361b17](https://github.com/okikio/opfs/commit/75361b1739fa688880850aa64d44eab635017e5e) ### Preview stored WARC
  blocks with explicit digest scope

  The optional archive/warc subpath indexes physical uncompressed WARC 1.0/1.1 records and reads selected stored-block
  ranges. Ordinal IDs retain duplicate record IDs without overwriting entries.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openWarc } from "@okikio/opfs/archive/warc";

  export async function preview(warcBytes: ArrayBuffer): Promise<void> {
    const archive = await openWarc(createBlobSource(new Blob([warcBytes])));
    const record = archive.entries.find((entry) => entry.type === "response" && entry.readable);
    if (record) {
      const preview = await archive.read(record.id, { length: Math.min(record.size, 1024) });
      console.log(record.recordId, record.fields, preview.bytes, preview.integrity); // integrity: "none"
    }
  }
  ```

  A normal read has no integrity claim. Explicit whole-block SHA1/SHA256 verification uses injected WebCrypto, defaults
  to a 1 MiB materialization ceiling and never verifies HTTP entity digests. ARC, gzip, revisit and segmentation
  reconstruction remain unsupported. Independent warcio fixtures verify the recorded profile.

  See [the complete profile and limits guide](docs/warc.md).
- [a4a1abeb](https://github.com/okikio/opfs/commit/a4a1abeb24c0b669b3bb2224709881406c5ca640) ### Access HDFS files with
  explicit NameNode and DataNode credentials

  Optional `webhdfs`, `driver/webhdfs` and `adapter/webhdfs` subpaths implement a bounded native HTTP profile. File data
  follows one admitted DataNode redirect; NameNode headers and delegation tokens are not automatically forwarded.
  Applications provide separate per-target authentication and exact allowed origins. No cluster discovery or Kerberos
  negotiation runs on import.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createWebhdfsClient } from "@okikio/opfs/webhdfs";
  import { createWebhdfsAdapter } from "@okikio/opfs/adapter/webhdfs";

  const client = createWebhdfsClient({
    endpoint: "https://namenode.example:9871/webhdfs/v1",
    root: "/user/app",
    dataOrigins: ["https://datanode.example:9865"],
    // Supply your cluster's independently authorized credentials for each target.
    auth: (_url, _target) => ({ query: { "user.name": "app" } }),
  });
  const files = createFileSystem(createWebhdfsAdapter(client));
  try {
    // The parent directory must already exist in this conservative file projection.
    await files.writeFile("/hello.txt", "hello");
    console.log(await files.readText("/hello.txt"));
  } finally {
    await files[Symbol.asyncDispose]();
  }
  ```

  The driver supports materialized replacement/native append and bounded file reads. It refuses canonical mkdir, rename,
  copy, positional update and streaming writes where native semantics do not establish the required primitive. Native
  mkdir and rename remain direct client operations. Nonrecursive DELETE cannot silently remove a nonempty directory. An
  append with a lost receipt is an unknown publication outcome, never an instruction to append again automatically.

  See [the complete protocol and authentication guide](docs/webhdfs.md) for redirect restrictions, LISTSTATUS_BATCH
  server requirements, bounds and recovery. Two-origin HTTP fixtures prove the exercised message/credential behavior;
  they do not establish real HDFS, Kerberos, encryption-zone or HA conformance. Reads remain server-trusted, with no
  immutable snapshot or replay identity inferred from a path or modification time.
- [f4100f71](https://github.com/okikio/opfs/commit/f4100f71ede41e43966c3261edc18dab2f9b32be) ### Preview selected
  archive members under explicit budgets

  New optional `archive/zip`, `archive/tar` and `view/zip` subpaths let applications list supported archives and read
  selected members under explicit source, request, decoding and output budgets. ZIP views expose read-only filesystem
  capabilities and refuse ambiguous paths. A prefix can remain checksum-pending; complete CRC verification requires
  consuming the whole member, and CRC does not authenticate its sender.

  See the archive guide for complete examples, ZIP/ZIP64 stored and DEFLATE profiles, the TAR profiles and exact
  unsupported cases. Partial DEFLATE access decodes from the member's start; range access does not imply cheap random
  access within compressed data. Encrypted ZIP members remain unsupported. Streaming archive creation is described in
  the separate writer guides.
- [ad617b6a](https://github.com/okikio/opfs/commit/ad617b6a5fd195146374c968974cf45fd80991cc) Download through explicit
  FTP or certificate-validated FTPS transports

  An explicit socket capability now supports native metadata, suffix downloads and bounded STOR uploads. FTPS requires
  certificate-validating, control-bound TLS from the injected transport; early download cancellation retires the session
  and uncertain publication is never retried automatically.

  ```ts
  import { openFtpClient } from "@okikio/opfs/ftp";
  import type { FtpReceiptType, FtpTransportType } from "@okikio/opfs/ftp";

  export async function download(
    transport: FtpTransportType,
    credentials: { host: string; username: string; password: string },
    path: string,
    destination: WritableStream<Uint8Array>,
    signal: AbortSignal,
  ): Promise<FtpReceiptType> {
    const files = await openFtpClient({
      ...credentials,
      transport,
      mode: "explicit-tls",
      timeoutMs: 60_000,
      signal,
    });
    const primary: unknown[] = [];
    try {
      const transfer = await files.openRead(path);
      await transfer.stream.pipeTo(destination, { signal });
      return await transfer.done;
    } catch (reason) {
      primary.push(reason);
      throw reason;
    } finally {
      try {
        await files.close();
      } catch (cleanup) {
        if (primary.length) throw new AggregateError([...primary, cleanup], "Download and connection cleanup failed.");
        throw cleanup;
      }
    }
  }
  ```

  See [the capability guide](../docs/ftp.md) for ownership, work limits, recovery and independent interoperability
  evidence.
- [a45594d6](https://github.com/okikio/opfs/commit/a45594d6837e9e300c5042dd80991b5dcf2bd5b8) Inspect preservation
  inventories and verify selected BagIt files

  BagIt 1.0 inspection now compares an explicit caller-owned inventory with manifests and supplies bounded selected-file
  SHA256/SHA512 verification. Coverage, fixity and author authentication remain distinct; no filesystem discovery or
  fetch URL execution occurs.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openBagit } from "@okikio/opfs/archive/bagit";

  export async function inspectBag(
    files: readonly { path: string; blob: Blob }[],
    subtle: Pick<SubtleCrypto, "digest">,
  ) {
    const bag = await openBagit([
      { kind: "directory", path: "data" },
      ...files.map(({ path, blob }) => ({ kind: "file" as const, path, source: createBlobSource(blob) })),
    ]);
    const manifest = bag.manifests.find((entry) => entry.algorithm === "sha512" && entry.kind === "payload");
    const row = manifest?.rows[0];
    const selected = manifest && row
      ? await bag.verify(manifest.id, row.path, { subtle, maxVerifyBytes: 1024 * 1024 })
      : undefined;
    return { coverage: bag.coverage, info: bag.info, selected };
  }
  ```

  See [the capability guide](../docs/bagit.md) for work limits, resource ownership, evidence and unsupported profiles.
- [a3a9297b](https://github.com/okikio/opfs/commit/a3a9297b3cb86db3272f191828fe12c100a700c9) Read native Dropbox file
  metadata and content, and use explicit upload-session offset evidence. Caller credentials and account context remain
  explicit; unknown publication is not retried automatically.

  ```ts
  import { DropboxClient } from "@okikio/opfs/dropbox";

  export async function preview(
    token: string,
    fileId: string,
    fetch: typeof globalThis.fetch,
    signal: AbortSignal,
  ): Promise<string> {
    const files = new DropboxClient({ token: () => token, fetch });
    const metadata = await files.stat(fileId, signal);
    if (metadata.kind !== "file" || metadata.rev === undefined) {
      throw new TypeError("Select a stored file.");
    }
    // The native revision route avoids switching to a newly edited file between
    // separate preview reads. Dropbox still controls revision retention/access.
    const bytes = await files.read(`rev:${metadata.rev}`, {
      at: 0,
      length: 1024,
      signal,
    });
    return new TextDecoder().decode(bytes);
  }
  ```

  See the [dropbox guide](../docs/dropbox.md) for ownership, finite limits, unsupported profiles and recovery.
- [c7c2bd09](https://github.com/okikio/opfs/commit/c7c2bd0915a009545d38e3ebe9fa4cfa556d7eba) Preview legacy ZipCrypto
  members with explicit password bytes

  Traditional ZipCrypto reads now support bounded STORED and DEFLATE previews with explicit password bytes. This
  obsolete cipher provides no authentication; short unverified prefixes can be wrong even when the weak password-header
  check passes.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(archiveBytes: ArrayBuffer, password: Uint8Array): Promise<Uint8Array | undefined> {
    const archive = await openZip(createBlobSource(new Blob([archiveBytes])));
    const entry = archive.entries.find((entry) => entry.kind === "file" && entry.encryption === "zipcrypto");
    if (!entry) return undefined;
    const result = await archive.read(entry.id, {
      password,
      maxPasswordBytes: 1024,
      offset: 0,
      length: Math.min(entry.size, 4096),
      verify: true,
      maxSourceBytes: 32 * 1024 * 1024,
      maxDecodedBytes: 64 * 1024 * 1024,
      maxOutputBytes: 4096,
      maxRequests: 1024,
    });
    console.log(result.integrity, result.encryption); // CRC evidence; authentication is always "none".
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/password.md) for work limits, resource ownership, evidence and unsupported
  profiles.
- [af50941e](https://github.com/okikio/opfs/commit/af50941e5937ec82bbd2ba4ca0f4ff1b0d982aa0) ### Bind exact byte reads
  to one object revision

  The optional `source` subpath opens immutable byte snapshots or remote objects pinned to a strong ETag or native
  generation. Shared byte/request budgets reject excessive work before another read. S3 and Azure refuse incompatible
  revision kinds and invalid range responses rather than returning bytes from an unintended extent.

  `adapter/read` exposes an explicitly read-only namespace and rejects writes before source consumption. Independent
  extensions can use `testing/source` to check exact reads, invalid extents, cancellation and fixture cleanup without
  loading a test runner or service on import. See the source and extension guides for ownership and capability limits.

  `openObjectSource()` now accepts the read-only `ObjectSourceBackendType` contract: metadata, ranged reads and optional
  namespace identity. Object clients and drivers can both supply it despite their different limit metadata; custom
  read-only providers do not need unused write, delete or list methods. Opaque immutable version IDs use a separate
  `version` kind, so they cannot be mistaken for an HTTP entity tag or decimal GCS generation.
- [7dff2fa3](https://github.com/okikio/opfs/commit/7dff2fa3030e8478b66bd1bc1e9bbb68d4a2dcd6) ### Reconcile Azure staged
  blocks across process loss

  The optional `transfer/azure` subpath captures a blob's initial ETag or absence and persists a fixed block layout with
  a caller-owned unique token. Restart reads the uncommitted block list instead of trusting process memory. Final
  publication applies the captured condition and session metadata atomically; a matching marker and extent distinguish
  an acknowledged publication from fully staged bytes after a lost final receipt.

  See [the complete continuation example](docs/azure-transfer.md) for application-owned atomic persistence, immutable
  source identity and exclusive writer ownership. The first profile admits at most 10,000 blocks of 4 MiB each; these
  implementation bounds are narrower than modern Azure service limits. Cancellation retains staged blocks. No terminate
  operation is invented because deleting a blob cannot safely stand in for aborting only its uncommitted blocks.

  ```ts
  import type { AzureClientType } from "@okikio/opfs/azure";
  import type { ByteSourceType } from "@okikio/opfs/source";
  import { createAzureSession, createAzureUploadDestination } from "@okikio/opfs/transfer/azure";
  import { createTransferCheckpoint, resumeTransfer } from "@okikio/opfs/transfer";

  export async function copy(client: AzureClientType, source: ByteSourceType, token: string) {
    const session = await createAzureSession(client, { key: "report.bin", size: source.size, token });
    const destination = createAzureUploadDestination(client, session);
    let checkpoint = createTransferCheckpoint(source, destination);
    // In-memory illustration only: durably save both records before promising process recovery.
    return await resumeTransfer({
      source,
      destination,
      checkpoint,
      chunkBytes: session.blockBytes,
      save: async (value) => {
        checkpoint = value;
      },
    });
  }
  ```

  Disposable Azurite tests kill fresh Node processes after block and publication acknowledgments, reopen the saved state
  and compare final bytes and metadata through the Azure SDK. This establishes the exercised emulator behavior, not
  production Azure authorization, durability or concurrent session safety. Borrowed clients and sources remain
  caller-owned.
- [1cdcd3b0](https://github.com/okikio/opfs/commit/1cdcd3b0ed4b639208e023b300a00956daa69e13) ### Read HTTP resources and
  use native WebDAV, B2 and Swift storage

  Optional `http`, `webdav`, `b2` and `swift` subpaths add explicit caller-owned authentication without ambient
  credential discovery. WebDAV uses file drivers/adapters; B2 and Swift use object drivers/adapters. HTTP opens one
  resource rather than inventing a directory listing:

  ```ts
  import { openHttpSource } from "@okikio/opfs/http";

  export async function preview(url: URL, token: string): Promise<Uint8Array> {
    const source = await openHttpSource(url, {
      headers: { authorization: `Bearer ${token}` },
      maxReadBytes: 4096,
    });
    return await source.read(0, Math.min(4096, source.size));
  }
  ```

  HEAD must provide a known length and strong validator. Redirects do not forward credentials. Exact range reads fail on
  ignored ranges or changed revisions. B2 preserves immutable opaque file IDs separately from ETags and GCS generations;
  filesystem removal creates a hide marker so deleting a current version cannot accidentally reveal an older one.

  See the HTTP, WebDAV, B2 and Swift guides for complete filesystem examples, concurrency restrictions and recovery.
  WebDAV and Swift have disposable real-server fixtures. B2 has deterministic protocol-fixture evidence only, and its
  bounded uploads are not resumable. The WebDAV file driver refuses removal because native collection DELETE is
  recursive and cannot atomically require a regular-file resource type. Native DELETE remains an explicit client
  operation. None of these additions imply certification for every deployment or middleware.
- [2fb3dbe4](https://github.com/okikio/opfs/commit/2fb3dbe4ce528fccb6ba10ab7317081c0aa4017f) ### Scan one-shot TAR
  streams and create bounded TAR/PAX or STORED ZIP32 archives

  TAR inspection now understands bounded PAX metadata and GNU long names/links. The new `archive/stream` subpath scans
  one-shot streams with single-use entry bodies and writes deterministic ustar/PAX output. The `archive/write` subpath
  writes STORED ZIP32 streams, including entries with unknown sizes through data descriptors:

  ```ts
  import { createTarStream, readTarStream } from "@okikio/opfs/archive/stream";
  import { createZipStream } from "@okikio/opfs/archive/write";

  const tar = createTarStream([{ name: "hello.txt", size: 5, body: new Blob(["hello"]).stream() }]);
  await readTarStream(tar, async (entry, body) => {
    if (entry.kind === "file") {
      for await (const bytes of body) console.log(new TextDecoder().decode(bytes));
    }
  });
  const zip = createZipStream([{ name: "hello.txt", source: new TextEncoder().encode("hello") }]);
  console.log((await new Response(zip).arrayBuffer()).byteLength);
  ```

  Unconsumed TAR bodies drain under the same budget before the next entry; returning `false` stops and cancels the
  source. Writers acquire sources lazily and retire active readers and iterators on cancellation. The TAR guide explains
  metadata precedence and link handling; ZIP creation enforces a portable relative-name policy. Neither writer extracts
  host files. Independent Python archive consumers check payloads, and the system TAR consumer checks PAX output.

  These are explicit profiles: no sparse TAR, encrypted ZIP output, ZIP64 output or DEFLATE writing. Reader support does
  not imply equivalent writer support. TAR header checksums do not authenticate payloads; ZIP CRC detects corruption
  without authenticating the sender. See the archive guides for finite metadata, source, decoded and output budgets.
- [e3d84582](https://github.com/okikio/opfs/commit/e3d84582e606cedd58b76e3c1d0fd8abf08f315d) Inspect unencoded 7z
  headers and preview stored COPY members

  A strict bounded 7z reader now separates directory/header CRC evidence from payload CRC evidence. Unencoded headers
  can expose compressed or encrypted member metadata; payload reads support single COPY streams only and can scan the
  complete selected file to verify a short preview.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { createArchiveLedger, openSeven } from "@okikio/opfs/archive/seven";

  export async function preview(archiveBytes: ArrayBuffer): Promise<Uint8Array | undefined> {
    const ledger = createArchiveLedger({
      maxSourceBytes: 16 * 1024 * 1024,
      maxRequests: 512,
      maxDecodedBytes: 16 * 1024 * 1024,
      maxOutputBytes: 4096,
    });
    const archive = await openSeven(createBlobSource(new Blob([archiveBytes])), { ledger });
    console.table(archive.entries);
    const file = archive.entries.find((entry) => entry.kind === "file" && entry.readable);
    if (!file) return undefined;
    const result = await archive.read(file.id, { length: Math.min(file.size, 4096), ledger });
    console.log(result.integrity, result.checks, result.work);
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/seven.md) for finite budgets, source ownership, exact unsupported profiles and
  independent fixture evidence.
- [d6fd1ee4](https://github.com/okikio/opfs/commit/d6fd1ee4d7e0607c7cde9ac25694ed856952e2cd) Preview WinZip AES STORED
  members through explicitly supplied native cryptography. Full ciphertext authentication precedes plaintext, while
  headers and filenames remain unauthenticated.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openZip } from "@okikio/opfs/archive/zip";

  export async function preview(
    archiveBytes: ArrayBuffer,
    password: Uint8Array,
    subtle: SubtleCrypto,
  ): Promise<Uint8Array | undefined> {
    const archive = await openZip(createBlobSource(new Blob([archiveBytes])));
    const entry = archive.entries.find((entry) => entry.kind === "file" && entry.encryption === "winzip-aes");
    if (!entry) return undefined;
    const options = {
      password,
      aes: { subtle, maxCiphertextBytes: 8 * 1024 * 1024, maxBlocks: 8192 },
      offset: 0,
      length: Math.min(entry.size, 4096),
      verify: false,
      maxSourceBytes: 9 * 1024 * 1024,
      maxDecodedBytes: 17 * 1024 * 1024,
      maxOutputBytes: 4096,
      maxRequests: 16,
    };
    const plan = archive.plan(entry.id, options);
    if (!plan.supported) throw new Error(`Preview exceeds policy: ${plan.reason}`);
    const result = await archive.read(entry.id, options);
    console.log(result.encryption, result.integrity, result.work);
    return result.bytes;
  }
  ```

  See the [aes guide](../docs/aes.md) for ownership, finite limits, unsupported profiles and recovery.
- [c26694de](https://github.com/okikio/opfs/commit/c26694decb327c4373f36991eb07b2c1830cf084) Read native Brotli and
  optional Zstandard streams through the existing bounded compression API. Select the format explicitly; unavailable
  native codecs refuse before acquiring the input, without a fallback dependency.

  ```ts
  import { decompressStream } from "@okikio/opfs/archive/compress";

  export function preview(input: ReadableStream<Uint8Array>, signal: AbortSignal) {
    return decompressStream(input, "brotli", {
      signal,
      maxSourceBytes: 1024 * 1024,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxOutputBytes: 4 * 1024 * 1024,
    });
  }
  ```

  Consume or cancel the returned stream to retire its acquired input reader. Brotli is a standard Web compression
  format; `zstd` requires a host extension. Native frame/window behavior remains runtime-owned, and neither format gains
  an independent checksum or authentication claim here. TAR composition reports integrity `none` at complete native EOF;
  early previews remain pending. See [compression ownership and limits](../docs/compression.md).
- [76c99fea](https://github.com/okikio/opfs/commit/76c99fea8716e325fd9e54db72369106232d76c7) Preview normal GNU and BSD
  ar members without extracting packages

  The normal physical archive reader validates GNU tables and BSD inline names, then returns exact selected payload
  extents. Member sources compose with compressed TAR preview without materializing a whole package; thin external
  references are refused.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { createArchiveLedger, openAr } from "@okikio/opfs/archive/ar";

  export async function preview(archiveBytes: ArrayBuffer): Promise<Uint8Array | undefined> {
    const ledger = createArchiveLedger({
      maxSourceBytes: 4 * 1024 * 1024,
      maxRequests: 512,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxOutputBytes: 4096,
    });
    const archive = await openAr(createBlobSource(new Blob([archiveBytes])), { ledger });
    console.table(archive.entries);
    const file = archive.entries.find((entry) => entry.kind === "file");
    if (!file) return undefined;
    const result = await archive.read(file.id, { offset: 0, length: Math.min(4096, file.size), ledger });
    console.log(result.integrity); // "none": ar has no payload checksum.
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/ar.md) for ownership, work limits, recovery and independent interoperability
  evidence.
- [973e77b1](https://github.com/okikio/opfs/commit/973e77b1752997cf91c997659f8d1091d3209f57) ### Browse selected TAR
  files through a read-only filesystem

  The optional view/tar subpath exposes indexed regular members after strict namespace validation. ZIP and CPIO use the
  same private path admission without converting their integrity contracts.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createBlobSource } from "@okikio/opfs/source";
  import { openTar } from "@okikio/opfs/archive/tar";
  import { createTarAdapter } from "@okikio/opfs/view/tar";

  export async function preview(file: Blob): Promise<Uint8Array> {
    const archive = await openTar(createBlobSource(file), { maxEntries: 10_000 });
    const fs = createFileSystem(createTarAdapter(archive, {
      maxSourceBytes: 4096,
      maxDecodedBytes: 4096,
      maxOutputBytes: 4096,
    }));
    try {
      return await fs.readFile("/notes/hello.txt", { at: 0, length: 4096 });
    } finally {
      await fs[Symbol.asyncDispose]();
    }
  }
  ```

  Links, duplicate paths, traversal and file/directory collisions reject before payload reads. Only requested TAR
  payload extents are fetched; header checksums never verify payload content. Closing a view leaves its source borrowed
  and usable.

  See [the complete usage and limits guide](docs/tar.md).
- [396914c6](https://github.com/okikio/opfs/commit/396914c695352703a6a8e7b6cfd50f63a59fa44a) ### Verify registry content
  before composing an archive source

  The optional oci subpath reads manifests, blobs and tag pages from an explicit registry/repository. Exact manifest
  bytes are SHA256-verified before parsing. A blob becomes an immutable byte source only after a bounded full download
  and hash check; partial streamed ranges remain explicitly server-trusted.

  ```ts
  import { OciClient } from "@okikio/opfs/oci";

  const registry = new OciClient({
    registry: "https://registry.example/",
    repository: "team/artifact",
    headers: () => ({ authorization: "Bearer replace-with-your-registry-token" }),
  });
  const manifest = await registry.getManifest("release");
  console.log(manifest.digest); // SHA-256 of this response's exact bytes; release can move later.
  if (manifest.kind !== "manifest" || manifest.layers?.[0] === undefined) {
    throw new Error("Select a manifest with an appropriate blob descriptor first.");
  }
  const descriptor = manifest.layers[0];
  const source = await registry.openBlobSource(descriptor.digest, {
    size: descriptor.size,
    maxBytes: 16 * 1024 * 1024,
  });
  console.log(source.stability); // immutable: the complete blob has already been fetched and verified.
  console.log(await source.read(0, Math.min(source.size, 64)));
  ```

  Registry credentials are caller-owned and are never forwarded through blob redirects. Optional exact-origin redirect
  allowlists admit credential-free followups. No Docker credential discovery, token challenge negotiation, image
  filesystem extraction, signature verification, pushes or referrers API is claimed. A pinned real Distribution registry
  verifies the pull profile, while authored fixtures test corrupt receipts and credential isolation. Native WebCrypto
  hashes whole bounded materialized values; it does not supply streaming digest verification.

  See [the complete ownership and protocol guide](docs/oci.md).
- [e1d2aa68](https://github.com/okikio/opfs/commit/e1d2aa68f1408e4193413156eafa9e2830eeb1c3) Preview MIME bodies and
  attachments with explicit encoding examination

  MIME multipart indexing scans bounded wire bytes; decoded previews return buffered bytes and never render HTML,
  authenticate senders or decrypt opaque bodies. Complete reads examine the entire transfer encoding, while prefixes
  report whether a suffix remains unexamined.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openMime } from "@okikio/opfs/archive/mime";

  async function previewAttachment(eml: Blob): Promise<Uint8Array | undefined> {
    const mail = await openMime(createBlobSource(eml));
    const attachment = mail.entries.find((part) => part.filenameStatus === "decoded");
    if (!attachment) return undefined;
    const result = await mail.prefix(attachment.id, 1024);
    console.log(attachment.filename, result.complete, result.work);
    return result.bytes;
  }
  ```

  See [the capability guide](../docs/mime.md) for finite budgets, source ownership, exact unsupported profiles and
  independent fixture evidence.
- [d8a22255](https://github.com/okikio/opfs/commit/d8a2225529b33cb423b5cd836deb5fa988d39271) ### Authenticate covering
  segments before returning encrypted previews

  The optional `crypto/tink` subpath implements one raw AES-GCM-HKDF SHA256 streaming payload profile through injected
  WebCrypto. Opening authenticates the final segment before trusting plaintext length; selected reads authenticate all
  covering segments before returning bytes. Explicit whole-envelope verification has its own admission budget.

  The application owns keys, associated data, exact profile parameters and ciphertext identity. This profile composes
  with archive byte sources but does not add password ZIP support, encrypted-write restart or a security-audit claim.
  See the encryption guide and independently produced Tink fixtures for the supported boundaries and interoperability
  evidence.
- [14208e8e](https://github.com/okikio/opfs/commit/14208e8efb116413bbf15898150a57608199981d) ### Use injected Cloudflare
  R2 and Workers KV storage

  Optional `r2`, `driver/r2`, `adapter/r2`, `driver/cloudflare-kv` and `adapter/cloudflare-kv` subpaths compose
  caller-owned Worker bindings without discovering global services or importing a provider SDK. R2 preserves its HTTP
  ETag conditions, exact ranges and upload version as separate facts. KV uses a reserved binary-value layout and bounded
  whole-value reads; its metadata, listing and absence remain eventually consistent. Neither binding profile adds
  multipart upload.

  See [complete binding examples and limits](docs/bindings.md). Focused tests exercise the documented structural binding
  contract, not a deployed Cloudflare account. Unknown native mutation outcomes require caller reconciliation.

  ```ts
  import { createR2Client } from "@okikio/opfs/r2";
  import type { R2BindingType } from "@okikio/opfs/r2";

  export async function save(bucket: R2BindingType): Promise<number> {
    const client = createR2Client(bucket, { maxUploadBytes: 1024 });
    const receipt = await client.put("hello.txt", new TextEncoder().encode("hello"));
    return receipt.size;
  }
  ```
- [00e8596e](https://github.com/okikio/opfs/commit/00e8596eda10dc8950abb5326304ac019edd1df5) ### Preview CPIO members
  without extracting the archive

  Optional archive/cpio and view/cpio subpaths index SVR4 newc/CRC records, resolve archived regular-file hard links,
  and read selected payload extents.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openCpio } from "@okikio/opfs/archive/cpio";

  export async function preview(archiveBytes: ArrayBuffer): Promise<void> {
    const archive = await openCpio(createBlobSource(new Blob([archiveBytes])), {
      maxSourceBytes: 4 * 1024 * 1024,
      maxRequests: 4096,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxEntries: 10000,
      maxNameBytes: 65536,
      maxMetadataBytes: 1024 * 1024,
    });
    const entry = archive.entries.find((entry) => entry.name === "report.txt");
    if (entry?.kind === "file") {
      const preview = await archive.read(entry.id, {
        length: Math.min(4096, entry.size),
        maxSourceBytes: 16 * 1024 * 1024,
        maxDecodedBytes: 16 * 1024 * 1024,
        maxOutputBytes: 4096,
      });
      console.log(preview.bytes, preview.integrity, preview.dataEntryId, preview.work);
    }
  }
  ```

  CRC prefixes verify the entire physical data-owner payload by default; this additive checksum is not authentication.
  newc has no payload checksum. Genuine GNU/BSD producer fixtures verify the supported profile; concatenated archives,
  compressed input and host extraction remain unsupported.

  See [the complete usage and limits guide](docs/cpio.md).
- [30aa381a](https://github.com/okikio/opfs/commit/30aa381a41a91bb20ae5d2c18ad085c63e13676e) ### Store small files
  through a caller-owned D1 binding

  Optional driver/d1 and adapter/d1 subpaths use a versioned row layout, atomic single-row replacement and bounded
  indexed metadata-only directory pages.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createD1Adapter } from "@okikio/opfs/adapter/d1";
  import type { D1BindingType } from "@okikio/opfs/driver/d1";

  export async function note(database: D1BindingType): Promise<Uint8Array> {
    const adapter = await createD1Adapter(database, {
      table: "application_files_v1",
      maxFileBytes: 256 * 1024,
      pageSize: 32,
      maxListEntries: 10_000,
    });
    const fs = createFileSystem(adapter, { coordination: "local" });
    try {
      await fs.writeFile("/notes/a.txt", "hello", { parents: true });
      return await fs.readFile("/notes/a.txt");
    } finally {
      await fs[Symbol.asyncDispose]();
    }
  }
  ```

  The implementation admits at most 1 MiB decoded files and whole-value reads; it supplies no compare-and-swap or
  multi-page snapshot. Native SQLite plus authored D1 envelopes verify SQL and uncertain acknowledgements, not deployed
  Cloudflare behavior. The application owns table migration and binding lifetime.

  See [the complete usage and limits guide](docs/d1.md).
- [9966e887](https://github.com/okikio/opfs/commit/9966e887bd13fc749e3d09d17d131ea0e649a90e) ### Inspect cabinet
  directories and read uncompressed members

  The optional archive/cab subpath indexes standalone CAB v1.3 metadata and reads exact NONE folder ranges. A verified
  preview can read complete covering blocks shared with neighboring files.

  ```ts
  import { createBlobSource } from "@okikio/opfs/source";
  import { openCab } from "@okikio/opfs/archive/cab";

  export async function preview(archiveBytes: ArrayBuffer): Promise<void> {
    const archive = await openCab(createBlobSource(new Blob([archiveBytes])), {
      maxSourceBytes: 4 * 1024 * 1024,
      maxRequests: 4096,
      maxDecodedBytes: 4 * 1024 * 1024,
      maxFolders: 256,
      maxEntries: 10000,
      maxBlocks: 10000,
      maxNameBytes: 256,
      maxMetadataBytes: 1024 * 1024,
    });
    const entry = archive.entries.find((entry) => entry.name === "report.txt");
    if (!entry || !archive.folders[entry.folderId]?.readable) return;
    const result = await archive.read(entry.id, {
      length: Math.min(4096, entry.size),
      maxSourceBytes: 65536,
      maxDecodedBytes: 65536,
      maxOutputBytes: 4096,
    });
    console.log(result.bytes, result.integrity, result.blocks, result.work);
  }
  ```

  MSZIP/LZX/Quantum payload decoding, cabinet sets and nonzero CFDATA reserved-area payloads remain unsupported.
  Independent gcab/cabextract fixtures and accepted mathematical vectors verify the narrow profile; reserved-byte
  diagnostics explain its explicit refusal.

  See [the complete profile and limits guide](docs/cab.md).

## 0.1.0-beta — 2026-12-16

This beta packages the current OPFS library for testing on npm and JSR. The Node, Bun, Deno, and browser adapters share
the same filesystem contract. Use the `beta` npm tag or request the exact JSR version to try it.

## 0.2.0 — 2026-12-16

### Minor changes

- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) S3-compatible listing can
  now select its explicit encoding dialect with `listEncoding: "form"`. The default remains `percent`, which preserves
  literal plus characters under Amazon S3's encoding contract.

  The pinned SeaweedFS4.41 emulator encodes a space as `+` while declaring `EncodingType=url`. Previously a file named
  `a b` appeared as `a+b` during listing. Recursive cleanup then attempted the wrong file and correctly refused to
  remove the still-populated directory. Select the provider's dialect once; the client, driver, adapter and filesystem
  share it:

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";
  import { createS3DriverFromClient } from "@okikio/opfs/driver/s3";
  import { createObjectAdapter } from "@okikio/opfs/adapter/object";
  import { createFileSystem } from "@okikio/opfs";

  const client = createS3Client({
    endpoint: "https://storage.example",
    bucket: "reports",
    region: "us-east-1",
    credentials: { accessKeyId: "your-key", secretAccessKey: "your-secret" },
    listEncoding: "form",
  });
  await using fs = createFileSystem(createObjectAdapter(createS3DriverFromClient(client), { prefix: "app" }));
  await fs.writeFile("/a b", "space");
  await fs.writeFile("/a+b", "plus");
  console.log((await Array.fromAsync(fs.readDir("/"))).map((entry) => entry.name));
  // a b and a+b remain distinct; list ordering belongs to the provider.
  await fs.emptyDir();
  ```

  Only declared URL-encoded keys and prefixes use this policy. Raw fields and continuation tokens remain exact; literal
  `%2B` text is not heuristically decoded. `client.listEncoding` exposes the immutable choice without network I/O.
  Physical objects are not renamed or migrated, and any previously created plus aliases require deliberate repair. The
  emulator regression exercises distinct space, plus, percent and nested names, pagination, byte reads and complete
  recursive cleanup. This does not claim that every compatible service uses the same encoding or that emulator proof
  establishes live Amazon S3 behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Object uploads and copies
  now return their own publication receipts. Previously a successful request was followed by `HEAD`; a concurrent writer
  could replace the object before that read and make the receipt describe another operation. `size` now comes from
  observed input or the pinned source, while ETag, version, and request identity come from the publication response. Use
  `head()` separately to read current state.

  ```ts
  import { AzureCommitError, createAzureClient } from "@okikio/opfs/azure";

  const blobs = createAzureClient({
    endpoint: "https://example.blob.core.windows.net",
    container: "reports",
    credential: { kind: "sas", token: "APPLICATION_SCOPED_SAS" },
  });

  try {
    const receipt = await blobs.put("today.txt", new TextEncoder().encode("ready\n"), {
      mediaType: "text/plain",
      ifNoneMatch: "*",
    });
    console.log(receipt.size, receipt.etag, receipt.requestId);
  } catch (error) {
    if (!(error instanceof AzureCommitError)) throw error;
    console.log(error.effect, await blobs.head(error.key));
  }
  ```

  Publication receives one transport attempt. A lost acknowledgement can follow a committed write, so the client raises
  `AzureCommitError` or `S3CommitError` with `effect: "unknown"` and the original cause. It neither blindly replays the
  publication nor aborts an uncertain S3 multipart completion. A later HEAD helps reconciliation but cannot prove which
  writer published it. Ordinary validation and authorization failures keep their original errors. S3 multipart/copy
  success requires a complete correctly shaped XML acknowledgement; `completeUpload()` returns its own `S3CommitType`
  identity instead of `void`.

  Azure block uploads and ranged copies now use a private 128-bit random attempt token plus a two-byte part number. Part
  retries retain the same identity. Concurrent attempts can fail when Azure discards a peer's staged blocks, but a
  successful commit cannot silently splice the peer's bytes. Source conditions are checked at HEAD and all copied ranges
  are pinned to the resulting ETag. An intervening source replacement fails rather than producing a mixed revision.

  **Azure migration:** the new decoded block-ID length is 18 bytes; the old length was 10. Stop old writers and finish
  or drain their staged uploads before upgrading against the same blob names. Azure requires equal lengths while old
  uncommitted blocks remain. Use a fresh object namespace when draining is impractical. The client never deletes a
  visible blob to clear staged work. This explicit compatibility boundary is why the change carries a minor bump.

  Empty streams must satisfy their declared size before any publication. Provider lists preserve exact whitespace,
  decode only the service's declared name encoding, and leave continuation tokens opaque. Fetch-normalized `.`/`..`
  object-key segments reject before dispatch. Physical preflight now distinguishes single-request bytes, multipart
  streams, Azure REST version limits, and disabled block upload. The focused runtime suite covers these behaviors with
  controlled overlap and response-loss models; these cases do not establish full live-cloud conformance or a performance
  claim.

  ### Keep applied properties stable while an operation runs

  A publication owns its options before asynchronous source or credential work starts. Nested metadata and source Date
  conditions are copied; the signal stays borrowed so cancellation remains live. Request headers and returned receipts
  use the same Fetch-normalized properties, including configured metadata defaults. For example,
  `{ metadata: { OWNER: " before " } }` sends and acknowledges `owner: "before"`. Mutating the options object while
  awaiting `put()` cannot change the receipt into a description of properties that were never published.

  S3 success XML must contain exactly one direct, nonempty scalar `ETag` in its expected result element. Nested and
  contradictory fields produce an unknown outcome rather than fabricating an acknowledged revision. The pure admission
  route and direct `copy()` also reject configured `copy: false` before source I/O.

  A server/proxy HTTP 5xx response to publication also has an unknown outcome: a gateway can fail after the upstream
  commit. The original structured provider error remains the cause, including status and request identity. Ordinary
  provider rejection responses retain their provider error. Reconciliation precedes any application retry.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Object-storage filesystems
  continue to validate the destination at the facade and again at the adapter before publication. This is the default
  for applications that need the existing validation path when saving binary state or exported reports. No consumer
  needs to enable a performance route to keep that behavior.

  An explicit `{ optimizations: { writeAdmission: true } }` option delegates destination admission to an adapter
  declaring `capabilities.validatesReplacement`. Delegation applies only to already materialized ArrayBuffer and view
  inputs. The adapter still reads fresh metadata, rejects file/directory collisions, and sends the current ETag
  precondition. This is validation at the adapter, not disabled validation.

  For an existing root-level file on S3 or Azure Blob, the two request paths are:

  ```text
  default: facade HEAD + marker HEAD + LIST -> adapter HEAD + marker HEAD + LIST -> PUT
  opt-in:                                     adapter HEAD + marker HEAD + LIST -> PUT
  ```

  Nothing is cached between writes. Parent checks, locks, cancellation, acknowledgement, and resource ownership keep
  their existing contracts. The opt-in route removes three requests from this warm binary replacement workflow; it does
  not establish a universal latency percentage or a live-cloud throughput claim. Keep the default when you require both
  validation stages.

  This complete Deno example uses an existing S3 bucket. Supply your endpoint, bucket, region, and credentials through
  the named environment variables before running it with environment and network permissions:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createS3Client } from "@okikio/opfs/s3";
  import { createS3DriverFromClient } from "@okikio/opfs/driver/s3";
  import { createObjectAdapter } from "@okikio/opfs/adapter/object";

  function required(name: string): string {
    const value = Deno.env.get(name);
    if (!value) throw new Error(`Set ${name} before running this example.`);
    return value;
  }

  const client = createS3Client({
    endpoint: required("S3_ENDPOINT"),
    bucket: required("S3_BUCKET"),
    region: required("AWS_REGION"),
    credentials: {
      accessKeyId: required("AWS_ACCESS_KEY_ID"),
      secretAccessKey: required("AWS_SECRET_ACCESS_KEY"),
    },
  });
  await using fs = createFileSystem(createObjectAdapter(createS3DriverFromClient(client)));
  const bytes = new TextEncoder().encode("new report");
  await fs.writeFile("/report.bin", bytes);
  console.log(new TextDecoder().decode(await fs.readFile("/report.bin")));
  console.log(fs.inspect().adapter.native.validatesReplacement); // true
  console.log(fs.inspect().optimizations.writeAdmission); // false
  ```

  Set `{ optimizations: { writeAdmission: true } }` in `createFileSystem()` only when explicitly choosing adapter-owned
  validation for binary replacements. Leaving the option absent, or setting it to false, keeps both validation stages.
  Custom adapters must explicitly declare the replacement-validation guarantee; omitting it keeps facade validation.
  Strings, Blobs, streams, append, and update retain facade validation. In particular, an invalid destination is
  rejected before the facade encodes a string, reads a Blob, or acquires an iterable producer. The provider benchmark
  includes both admission routes, independent request-count controls, complete byte checks, and the official SDK
  comparisons.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) File copy now publishes from
  an exclusively owned sibling on native hosts, preserving an existing destination if copying fails. Move validates the
  source before any overwrite removal. Existing tree/kind replacement defaults to rejection; choose `preserve: false`
  explicitly for best-effort recursion. `exclusive: true` requests admitted atomic no-replace; host copy supports it,
  while portable host rename rejects before mutation. Inspection and pure plans expose the scoped publication facts.
  Host acknowledgement does not promise crash-durable publication.

  ```ts
  await fs.copy("/draft.bin", "/published.bin", { overwrite: true });
  console.log(fs.inspect().adapter.publication);
  console.log(fs.plan({ operation: "move", path: "/draft.bin", destination: "/new.bin", exclusive: true }));
  ```

  Positional resources serialize complete native operations, cap pending buffers/operations, and reserve a winning
  close/abort slot. The default is 64 MiB/64 per resource; awaiting each write requires no new controls. Preserve caller
  buffers until settlement. Synchronous reads clamp EOF cursors, and handle seek/truncate obey their WritableStream
  terminal state. Host removal unlinks links without traversing their target, rejects stable alias ancestors and
  includes foreign entries in structural enumeration. Web Storage deletion snapshots keys before yielding.

  Deno KV v3 replaces generation-age deletion with durable writer state, immutable-part CAS/accounting, atomic
  publication and retirement, renewable read pins and versioned collector claims. Applied-but-unacknowledged pin
  operations reconcile the same token and decrement only present records. Reader suspension beyond its lease rejects;
  age never alone permits collection. `adapter.driver.collect()` returns bounded progress/cursor, `maintenance` is pure
  and `probe()` reads live retention. Optional aggregate partition admission prevents unlimited retained bodies when
  maintenance stalls.

  ```ts
  const adapter = createDenoKvAdapter(db, { prefix: "new-reports" });
  const fs = createFileSystem(adapter);
  await fs.writeFile("/result.bin", bytes);
  console.log(await adapter.driver.probe());
  const pass = await adapter.driver.collect();
  if (pass.cursor !== undefined) await adapter.driver.collect({ cursor: pass.cursor });
  ```

  Stop legacy writers and export/import their visible files to a fresh v3 prefix before switching consumers. There is no
  automatic destructive layout migration. Read-only logical access still needs private pin writes. Repeated maintenance
  and application quota remain necessary unless aggregate limits are configured.

  Reverse KV bridges now default to marked `/.opfs-kv` ownership, reject `/`, preserve exact JS-string keys (including
  empty segments and lone UTF-16 units), and clear only owned value leaves. Unstorage performs its own documented
  normalization first. Legacy namespaces require explicit export/import. Object adapters reject simultaneous file/prefix
  identities; pure plans translate physical prefixes and actual native/fallback sources before admission.

  [Storage ownership and publication](../docs/storage.md) teaches the full contracts, migration, resource costs and
  residual runtime/provider boundaries. Focused fault tests and real local runtime tests establish the listed cases; no
  numeric performance improvement or universal cloud guarantee is claimed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Host storage now accepts an
  explicit deployment profile. Ordinary roots retain the existing API and owned sibling copy staging. A native runtime
  exposing `copyFile`, `link`, and `rename` does not establish that every mounted filesystem supports those primitives:
  real Mountpoint and BlobFuse runs rejected different parts of staged copying.

  Select the actual known mount mode once at the composition root:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createNodeAdapter } from "@okikio/opfs/adapter/node";

  const fs = createFileSystem(createNodeAdapter({ root: "/mnt/s3/app", profile: "mountpoint-s3" }));
  try {
    await fs.writeFile("/draft", "new result");
    console.log(fs.plan({ operation: "copy", path: "/draft", destination: "/result" }).supported); // false
    // Explicit best-effort copying uses read/write and may expose a partial destination on failure.
    await fs.copy("/draft", "/result", { preserve: false });
  } finally {
    await fs.close();
  }
  ```

  Node, Deno, and Bun share the same option. The mountpoint-s3 preset targets general-purpose S3 with the documented
  writable/delete flags; blobfuse-block targets block-blob mode. Both reject default strong publication before metadata,
  parents, staging, directory traversal, locks, or source acquisition. Turning off native copy/move cannot bypass the
  requirement. No EPERM inference or automatic weaker retry is added. Atomic exclusive no-replace remains a separate
  requirement and rejects a direct writer.

  Complete caller declarations, including read-only policy, are available through `@okikio/opfs/driver/host`. Profiles
  are validated, copied, frozen, and inspectable. Read-only policy reaches indirect parents and KV/unstorage namespace
  mutations before I/O. Mutable resources in the two mount presets remain conservatively unadmitted until their complete
  workflow is independently established. This is a deployment contract, not live discovery or a crash durability
  promise. [Host roots](../docs/host.md) teaches ordinary and advanced examples, supported modes, ownership, publication
  alternatives, and limits. Existing application publication queues remain application-owned.

### Patch changes

- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Directory admission now
  follows object-store continuation pages instead of treating one empty page as absence. This credential-free protocol
  model demonstrates the public composition and a later-page descendant:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createObjectAdapter } from "@okikio/opfs/adapter/object";
  import { defineObjectDriver } from "@okikio/opfs/driver/object";
  import type { ObjectBackendType } from "@okikio/opfs/driver/object";

  const backend: ObjectBackendType = {
    name: "paged-demo",
    capabilities: { rangeRead: false, streamRead: false, streamWrite: false, copy: false, conditionalWrite: false },
    async head() {
      return null;
    },
    async get() {
      return new Blob().stream();
    },
    async put() {
      throw new Error("This read-only model has no publication operation.");
    },
    async delete() {
      throw new Error("This read-only model has no deletion operation.");
    },
    async list({ prefix, cursor }) {
      if (prefix !== "reports/") return { objects: [], prefixes: [] };
      if (cursor === undefined) return { objects: [], prefixes: [], cursor: "next" };
      return { objects: [{ key: "reports/result", size: 1 }], prefixes: [] };
    },
  };
  const fs = createFileSystem(createObjectAdapter(defineObjectDriver(backend, { name: backend.name }), {
    maxListPages: 100,
  }));
  try {
    console.log((await fs.stat("/reports")).kind); // directory
    console.log(fs.inspect().optimizations.writeAdmission); // false
  } finally {
    await fs.close();
  }
  ```

  S3 and Azure adapter option aliases expose the same `maxListPages` policy. The default is 10,000 pages per scan, an
  application bound rather than a service limit. Exhausted policy, repeated cursors, foreign-prefix responses, and
  provider errors reject explicitly. Empty-directory deletion checks all needed pages; lazy consumer return stops more
  requests. Facade and adapter destination validation remain enabled by default. Explicit binary write-admission
  delegation still retains adapter validation. Conditional providers now use fresh exact-object preconditions for bytes,
  streams, and absent creation; native copy carries the source ETag observed by admission. These are exact-object
  fences, not atomic ownership of the whole prefix hierarchy. Nonconditional providers retain their weaker contract.

  The same review prevents diagnostics from changing live routes, retains construction-time read-only policy, rejects
  record/bridge mutation before indirect storage work, excludes malformed or foreign namespace aliases, and protects a
  Deno KV reader whose pin renews after the collector's expired listing snapshot. Pin deletion uses its current version
  and deadline together, retaining exact accounting. [Adapter contracts](../docs/adapters.md) and
  [storage ownership](../docs/storage.md) describe the boundaries and scan costs.

  Direct host-driver signals now remain active after a read stream opens and between awaited append/update setup,
  partial writes, and final truncation. Aborting releases the native source or acquired file before subsequent work is
  admitted. Bun retains its ordinary fast path and uses the Node-compatible cancellation lane for signal-aware complete
  reads and replacements. Already dispatched host work can still complete; these controls do not promise rollback.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Request normalization also
  preserves the event that owns the failure. A concrete quota or permission rejection keeps that category when caller
  cancellation is observed beside it, including equal-valued observations. An owned preparation abort winner keeps
  `aborted` when its terminal observer fails; the complete aggregate stays in `cause`. Borrowed aggregate shapes cannot
  grant that cancellation category.

  ### Keep storage failures and resource retirement failures inspectable

  A rejected operation can have two distinct failures: the write or copy fails, then retiring its input or private stage
  also fails. The caller now receives both events. Filesystem normalization keeps the primary category, such as
  `aborted` or `not-supported`, and retains the complete owned aggregate as its cause.

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  const fs = createFileSystem(createMemoryAdapter(), { maxBufferedWriteBytes: 2 });
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(Uint8Array.of(1, 2, 3));
    },
    cancel() {
      throw new Error("The application producer failed to retire.");
    },
  }, { highWaterMark: 0 });
  try {
    await fs.writeFile("/video", source);
  } catch (error) {
    if (error instanceof FileSystemError) {
      console.log(error.code, error.operation, error.path);
      if (error.cause instanceof AggregateError) {
        for (const failure of error.cause.errors) console.error(failure);
      }
    }
  } finally {
    await fs.close();
  }
  ```

  This value-store example exceeds the configured byte limit and also fails producer cancellation. The primary category
  remains `too-large`; its cause exposes both events. A source that retires successfully leaves only the primary
  failure.

  The category comes from the actual primary event recorded by this library's release owner. An arbitrary aggregate's
  first error or `cause` does not grant that authority. Separate events remain separate even when both reject with the
  same Error object, `null`, or `undefined`. An explicitly supplied undefined cause also remains an own property;
  omitting the constructor argument leaves the cause absent.

  Cause presence follows the native Error contract in both compiled JavaScript and runtimes that strip TypeScript. The
  declaration adds no runtime field. A supplied cause uses Error options, including `undefined`, so the property is
  non-enumerable instead of appearing in ordinary object keys. This matters when diagnostics distinguish an omitted
  cause from an explicitly observed undefined rejection.

  Record write admission now waits for input cancellation even when the configured mode or policy rejects the write.
  Native facade writes join their exact byte owner after failed driver acquisition. Byte metrics use the same owned
  stream lifetime instead of a detached transform pipeline. None of these paths can report retirement complete while
  their physical cancellation is still pending.

  The streaming copy fallback has the same rule. After acquiring a readable source, failure to acquire the destination
  writer retires that source and waits for cancellation. A simultaneous caller abort and a producer cancellation failure
  remain independently inspectable beside the destination failure.

  Recursive copy and directory clearing join every admitted sibling before releasing their tree lock. A traversal can
  reject with `undefined` or `null`; either value is a real failure, rather than evidence of success. Independent
  siblings that reject with the same value remain two events. Delivery of one recorded child failure through the bounded
  queue's race does not invent a third event. These operations are still partial mutations, so a caller must inspect the
  tree before retrying after failure.

  Repeated facade `close()` and asynchronous disposal calls now join the same adapter disposal outcome. A second close
  cannot succeed while the first physical disposal is pending or after it failed. Closing stops new facade admission;
  callers retain ownership of returned streams and file resources. Settle their work before closing a facade configured
  with `disposeAdapter: true`.

  Byte admission also distinguishes a genuinely empty view from a detached or resized out-of-bounds view. Both invalid
  views can report zero `byteLength`, which previously let a host stream writer skip them as empty input. The shared
  check uses intrinsic typed-array validation before native mutation; it reads no payload and makes no copy. The
  [ECMAScript typed-array contract](https://tc39.es/ecma262/multipage/indexed-collections.html#sec-%typedarray%.prototype.at)
  defines that backing-store validation. A caller still owns later mutations of borrowed buffers. Host replacement can
  truncate before consuming input, so rejecting an invalid view does not promise rollback of the old file.

  Preserving copy also distinguishes an owned stage from its old pathname:

  ```text
  reserve private stage → copy bytes → move stage to destination
         │                    │                    │
         └── failure ─────────┘          successful move consumes the stage
         retire owned stage                         leave old name alone
         keep cleanup faults              a new entry there has a different owner
  ```

  When publication fails, cleanup removes the retained stage and reports independent removal faults alongside the copy
  failure. When a move succeeds, the stage has been consumed. A later entry at its old name belongs to someone else and
  must not be removed by this operation. These rules preserve existing destination bytes on the declared preserving
  route; they do not add transactions across unrelated adapters or protection against every external filesystem race.

  Behavior controls hold rejected-input cancellation open, retain null and undefined cleanup reasons, inspect primary
  categories and all causes, and recreate an entry at a consumed stage name. They also require the original destination
  bytes to survive failed publication, hold destination-rejection cancellation and disposal open, and retain independent
  concurrent and traversal failures. Passing these controls establishes those scenarios; final runtime, browser and
  provider gates exercise the complete composed routes.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Join IndexedDB
  transactions before publishing their result

  An IndexedDB request can succeed before its transaction commits. The driver now installs terminal observation before
  object-store and request effects, and waits for the actual transaction `complete` or `abort` event. This applies to
  `get`, `set`, `delete`, direct-child listing, and the transaction-backed file write. Reads and listings release their
  transaction observation before returning stored values to the caller.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { openIndexedDbAdapter } from "@okikio/opfs/adapter/indexeddb";

  const adapter = await openIndexedDbAdapter({ name: "project-files" });
  await using fs = createFileSystem(adapter);
  await fs.writeFile("/notes.txt", "Remember the transaction boundary.");
  console.log(await fs.readTextFile("/notes.txt"));
  // Remember the transaction boundary.
  // Disposing fs releases the database handle opened by openIndexedDbAdapter.
  ```

  The native transaction still supplies atomic replacement and same-store serialization for the driver's
  read-modify-write file operations. These changes add lifecycle accounting; they do not turn several independent facade
  calls into one transaction. They also do not promise strict disk flushing in every browser. `complete` acknowledges
  commit under the browser's selected durability policy. See the
  [IndexedDB transaction lifecycle](https://w3c.github.io/IndexedDB/#transaction-lifecycle) and
  [durability options](https://w3c.github.io/IndexedDB/#enumdef-idbtransactiondurability), currently specified in the
  IndexedDB 3.0 Editor's Draft.

  A bubbling request `error` event is not sufficient to declare that the transaction aborted: the application can cancel
  that event and let the transaction commit. The exported `committed(transaction)` helper now waits for actual
  `complete` or `abort` and preserves caller-installed event attributes. `result(request)` acknowledges the request and
  also releases its event observation; it does not acknowledge commit on its own.

  ```ts
  import { committed, result } from "@okikio/opfs/driver/indexeddb";

  const opened = indexedDB.open("native-records", 1);
  opened.onupgradeneeded = () => opened.result.createObjectStore("entries");
  const db = await result(opened);
  try {
    const transaction = db.transaction("entries", "readwrite");
    const done = committed(transaction); // Install terminal observation before mutation.
    await Promise.all([result(transaction.objectStore("entries").put("hello", "greeting")), done]);
    // A successful request has now been followed by actual commit.
  } finally {
    db.close();
  }
  ```

  `result(request)` also accepts a native request whose event already finished. It installs observation, reads the
  declared `readyState` once, and admits the final `error` and, on success, `result` fields. That completed-state
  receipt belongs to this acquired request; replay of its terminal event acknowledges the receipt without reading the
  fields again or adding the same failure twice. A field getter that throws is an admission fault, not proof that the
  native request failed. A transaction or internally opened database owner still joins its actual later terminal
  observation and retains separately observed faults. The standalone helper acknowledges only the acquired request's
  observable result, including a declared shadowed error field; it does not prove commit or own interruption of a
  caller's request. `committed(transaction)` must be installed before terminal dispatch because native transactions have
  no equivalent completed-state replay field.

  ### Keep the original failure when retirement also fails

  Native APIs can be wrapped by application instrumentation. A wrapper can install a listener and then throw, or throw
  while removing it. The driver reserves removal before each setup effect and attempts every reserved removal once. If
  listener installation is refused, it also tries the declared `on*` event channel, preserves its prior handler and
  receiver, and restores the original handler and own descriptor during retirement. The same native `Event` delivered
  through both channels is one receipt; equal error values from different effects are separate observations.

  A setup or operation failure triggers an attempted transaction abort. The abort event with null native transaction
  error acknowledges that rollback; it is not an invented second failure. A separately observed request or transaction
  error, abort-method refusal, handler fault, or removal failure is retained. One failure rejects with that original
  value; several reject with an `AggregateError` in observation order, including actual null and undefined values. Its
  primary remains available to filesystem error normalization.

  An abort method that refuses before its native effect can leave a transaction or upgrade free to commit; connection
  closure is not rollback of an already committed schema. A removal failure after successful commit does not mean that
  the write was rolled back. Check the operation's actual storage outcome before retrying a write that failed during
  retirement. Caller cancellation is checked at admission and recorded before abort is attempted; a reentrant options
  getter cannot publish a new write after that cancellation was claimed.

  The fallback also observes explicit PromiseLike work returned by its saved handler. It joins that work after physical
  terminal observation, listener removal and unpublished connection closure. This is package retirement ownership, not a
  claim that native event dispatch awaits async handlers. A handler that never settles can hold this cooperative join;
  it must not await the very operation whose retirement is waiting for it. Plain return values remain inert, and the
  original value still reaches native event dispatch, including false for cancellation. Callback rejection and a
  separate then getter or invocation failure remain separate observations. The ownership boundary is the saved handler's
  returned PromiseLike settlement and the direct then invocation. The invocation's own return value is outside that
  settlement protocol and is not recursively followed. The first requested settlement adopts its resolved value:
  `resolve(heldPromise)` keeps the join pending until that promise settles. A later resolve or reject cannot replace
  that choice, while an actual synchronous then invocation throw is retained separately. The native fallback controls
  hold a nested promise, verify that listener retirement and unpublished connection closure already occurred, and then
  release or reject the nested promise before the operation settles.

  An internally opened database remains unpublished until schema upgrade, open completion, observation retirement and
  driver construction succeed. An upgrade failure attempts abort of the acquired upgrade transaction; a construction
  failure closes the unpublished database handle. Each package-owned abort or close is attempted once, including when a
  borrowed method performs its effect and then throws. A late open success following refused observation closes the
  exposed handle rather than publishing a driver.

  There is an operational limit when both declared observation channels refuse setup. The driver can attempt transaction
  abort and retain best-effort hooks, but an open request has no cancellation API before its upgrade transaction is
  acquired. An immediately rejected open Promise cannot certify the physical retirement of an unobservable pending
  request or deliver a later cleanup failure through that same Promise. A borrowed capability that never exposes its
  terminal outcome has no invented timeout or alternate native bypass. Injected databases remain caller-owned unless
  `disposeDatabase` transfers ownership.

  The maintained browser controls use actual IndexedDB databases, requests, transactions and AbortController signals.
  They check original stored values after rollback, committed replacements, terminal event receipts, preserved handlers,
  all removal attempts, raw equal-valued failures and unpublished connection closure. Source formatting and lint are
  separate from those runtime controls; this note makes no timing, throughput or cross-browser pass claim.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Classify file creation
  against the entry observed under its lock

  `getFileHandle(path, { create: true })` now rejects with `type-mismatch` when its locked recheck finds a directory.
  Previously, a directory that appeared after the first missing-entry check could receive a file-shaped handle. The
  second check already avoided overwriting an existing file; it now also refuses the wrong entry kind.

  ```text
  initial stat: missing → acquire file lock → locked stat
                                           ├─ missing: create an empty file
                                           ├─ file: return a handle without truncating it
                                           └─ directory: reject type-mismatch and release the lock
  ```

  For example, an application that imports a directory while another task requests a file handle can classify the
  refusal using the public error fields:

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  await using fs = createFileSystem(createMemoryAdapter(), { disposeAdapter: true });
  await fs.ensureDir("/imports");
  try {
    await fs.getFileHandle("/imports", { create: true });
  } catch (error) {
    if (!(error instanceof FileSystemError) || error.code !== "type-mismatch") throw error;
    console.log(error.operation, error.path); // get-file /imports
  }
  ```

  The lock coordinates participating facade operations. This check does not make external host writers atomic, and a
  returned handle is not a permanent reservation of its entry kind. A creation refusal releases its lock so the
  application can correct the path and retry. An existing file remains intact when the recheck finds it.

  `readDir()` also reports `operation: "read-dir"` when its physical-entry guard refuses a link or foreign entry. It
  previously reported `empty-dir`, which could send diagnostic or recovery code down the wrong route. The guard still
  refuses traversal before metadata lookup or child enumeration. Callers should classify the stable code, operation and
  path instead of matching the human-readable message.

  Held native-storage controls cover both kinds appearing after absence, unchanged existing bytes, zero writes on
  refusal, and successful retry after lock release. Separate listing controls cover link and foreign refusal plus an
  ordinary-directory positive control. These changes add one local kind comparison; no performance measurement or
  broader external-writer guarantee is claimed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Browser fixture startup now
  has an explicit owner before storage assertions begin. Run the same public task:

  ```sh
  mise run test:browser tests/browser/iframe.spec.ts tests/browser/readiness.spec.ts --retries=0
  ```

  A retained Chromium cross-origin trace showed navigation complete while the child fixture's module graph was still
  loading. The default 30-second test deadline expired; API readiness and the exact embedding assertions completed only
  during teardown. The trace does not distinguish cold dependency transforms from browser scheduling or animation-frame
  polling. It establishes that the old harness charged unrelated acquisition to the functional body.

  HTTP200 still admits each fixture server. A separate Playwright fixture now owns a new page, bounded native navigation
  and exact callable API admission before handing it to the test. Numeric polling observes module installation without
  requiring a rendered frame. The ordinary body remains 30 seconds; malformed APIs, real load faults and missing
  readiness remain failures. While native navigation is in flight, listeners retain load faults without aborting its
  transaction. After bounded native navigation settles, recorded faults or failed main-response status refuse admission
  before API polling. Later faults can cancel the stable API wait; native rejection and recorded load errors remain
  independent. The containing page owns an iframe's retirement, while its provided browser context remains borrowed.

  ```mermaid
  flowchart LR
    server[HTML server admitted] --> page[Acquire owned page]
    page --> api[Native navigation and callable API admission]
    api --> body[Original behavior and byte assertions]
    body --> close[Await owned page close]
  ```

  The 90-second fixture slot is shared by setup and teardown in pinned Playwright 1.62.1, with the suspended test body
  excluded. Completed acquisition has at most 60 seconds, leaving 30 seconds of that slot for retirement. Native waits
  check remaining time before dispatch. Page creation and close have no cancellable timeout of their own, so the
  framework and outer watchdog still own a pending native call. A reserved interval is not a guarantee that a hung OS
  operation stops.

  Tests use the admitted page directly:

  ```ts
  // Inside tests/browser/example.spec.ts
  import { expect } from "@playwright/test";
  import { test } from "./ready.ts";

  test("the fixture exposes a callable probe", async ({ ready: page }) => {
    expect(await page.evaluate(() => typeof Reflect.get(globalThis, "opfsTest")?.probe)).toBe("function");
  });
  ```

  Persistence and isolation stories keep their authored writes, actual reloads/closes and independently observed reads
  in the body, with explicit finite multi-document scenario owners. Benchmark imports have a separate document admission
  before sampling; the timed callbacks and their exact-byte warmup/sample loops remain unchanged. Correctness pages no
  longer eagerly import the benchmark support graph. No retry, global suite timeout or capability skip was added. Worker
  import handshakes remain a separate review boundary rather than an implied repaired behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Prepare one committed
  source snapshot, even while the original checkout changes

  Checking a working-tree hash before and after release gates did not prove that all gates saw the same code. A gate
  could observe version A, a builder could pack version B, and an editor could restore A before the final hash. Those
  bytes could receive a source receipt for code they did not contain.

  `release:prepare` now requires a clean committed revision and runs gates and packing in an owned clone of that exact
  revision. Installed dependency bytes are copied independently; workspace aliases point into the clone. A restored edit
  in the original checkout cannot enter the tarball. A retained original edit refuses preparation. Planning and
  versioning remain available while editing.

  ```sh
  mise run release -- --operation plan
  mise run release -- --operation version
  # Review the generated versions, changelogs and source; commit that reviewed state.
  mise run release -- --operation version
  # Inspect .tmp/releases/prepared.json and its gate evidence before publication.
  mise run release -- --operation publish both
  mise run release -- --operation publish both
  ```

  Each gate checks source identity before and after execution. Snapshot reports are retained with source provenance
  under a unique release evidence directory; existing local reports and dependency workspaces are preserved. Copied
  archives are hashed again, and the receipt binds them to revision, source and durable gate evidence. Registry upload
  rejects a changed archive, source or evidence receipt. An independent regression edits the original A→B→A between
  gates, extracts the actual tarball member and compares it with authored expected bytes from A.

  This uses additional disk space for owned dependency and downloaded-source copies. Downloaded Deno source metadata can
  seed a cold owned cache; compiler state and semantic databases are not shared. External source aliases reject rather
  than borrow another checkout. Unix read-only permissions prevent accidental mutation, not hostile same-user tasks.
  Snapshot cleanup settles before a receipt is issued, and a gate failure remains distinct from a cleanup failure.
  Failed cleanup is recorded as failure even when the preceding gate passed.

  These are release-input guarantees, not evidence that a package version is published. Existing registry and fresh
  public consumer checks remain necessary.

  Preparation also rejects Unix UID 0 with an instruction to use an ordinary account. Root bypasses readonly source
  permissions, so ordinary-account execution is part of this release contract. Same-user hostile tools that deliberately
  change permissions remain outside the accidental-write guard.

  Maintainer preparation also refuses Windows, where this task has no proven physical source-write guard. Use the
  ordinary-account Unix CI runner to prepare a release. Library consumer runtime support is unchanged.

  Task output paths follow the same ownership boundary: coverage cleanup and Playwright traces/screenshots recreate
  leaves under writable `.tmp/reports/`, while maintained source and its ancestors remain readonly. This lets a release
  gate clean its previous output without granting it permission to replace source files.

  OPFS quality has two canonical phases. Ordinary `mise run check` runs `mise run prepare:deps && mise run check`,
  preserving the full previous sequence. The first command runs real `deno ci`: Deno removes and recreates the root
  `node_modules` entry even when its contents are writable. Release preparation therefore runs that dependency phase
  once in the owned clone before making its root readonly. It records the actual command status, raw stdout/stderr, and
  source hash/revision before and after installation. It checks the original checkout too. A failed install or a
  retained source/revision change refuses preparation before any immutable source gate.

  After installation, preparation removes write permissions from every maintained file and source ancestor through the
  clone root. It invokes the committed `quality:source` task, which owns the complete quality remainder, followed by the
  existing runtime, browser, provider, Linux, benchmark and package gates. Source gates never thaw the root or repeat
  destructive dependency installation. No environment flag can replace installation proof with a claimed success. The
  installation phase has a distinct permission boundary: maintained inputs are identity-checked there; physical readonly
  protection begins before source gates. Same-owner hostile actions remain outside the ordinary-tool guard.

  Dependency logs are streamed into a unique `.tmp/releases/snapshot-<revision>-<attempt>/dependencies/` directory.
  Their exact hashes and paths are retained in gate evidence and checked before upload. The publish workflow carries
  those raw files into resumed jobs. Capture and SHA-256 verification use streams and a fixed 64 KiB hashing buffer, so
  a large dependency log is not loaded as one large in-memory result. Cold preparation can download and install the full
  locked graph, and Deno may discard the initial independently copied dependency tree; this costs disk space and
  installation time. A failing phase still retains its raw diagnostic evidence and awaits owned snapshot cleanup.
  SPARQL's `deps` task checks its dependency firewall and does not run `deno ci`, so its canonical verification DAG
  stays inside the protected source phase.

  A dependency log write failure stops the directly owned task CLI and waits for its reported status and both raw
  streams. Logging, stop and close failures remain independent errors and refuse a prepared receipt. Stopping
  `deno task` does not prove that every spawned install descendant stopped; a descendant can retain a pipe. The bounded
  outer aggregate/container watchdog remains the final process boundary. Preparation does not claim process-group or
  daemon-wide ownership.

  Raw dependency output is copied as bytes through explicitly owned stream readers and file writes. A short file write
  retains the unwritten suffix before the next read; a zero-byte or invalid write refuses preparation instead of losing
  output or looping forever. This preserves binary diagnostics and split UTF-8 bytes as well as ordinary console text.
  Reader cancellation, lock release, and file close failures remain independent evidence failures. Successful console
  output alone cannot prove useful capture: behavioral controls compare the retained bytes through three-byte file
  writes and require write rejection or zero progress to block every source gate and prepared receipt.

  Browser fixture servers load their TypeScript configuration natively in Deno. The bundled loader can emit a temporary
  module beside a maintained configuration file; protected source correctly refuses that write. Native loading keeps
  fixture startup inside the same readonly contract as the rest of preparation, without relaxing permissions or enabling
  live source changes.

  ### Retain browser-profile diagnostics without borrowing their targets

  Release preparation now distinguishes executable input admission from diagnostic report capture. A retained Firefox
  profile lock could be dangling after the browser closed, causing report copying to stop at `realpath` and discard
  later independent reports. Report links now remain inert metadata with their exact raw target bytes; contained,
  escaped, absolute, cyclic and dangling targets are never followed or recreated. Native sockets, FIFOs and devices
  likewise remain metadata. Strict source, dependency and cache copying is unchanged.

  Each attempt exclusively acquires `.tmp/releases/reports-<revision>-<attempt>/reports` and a uniquely named sibling
  JSON-lines catalog. Inspect the actual paths and catalog SHA in the gate journal's `reports` fields; previous journals
  remain readable, and dependency logs retain their existing snapshot namespace. Regular binary files copy
  independently. One file failure retains its original cause and partial observation while sibling reports continue.
  Catalog-write, handle-close, hashing and cleanup failures remain distinct. The original failed gate still fails
  preparation, and partial diagnostics do not authorize publication. Root/parent alias and destination collision guards
  remain mandatory. There is no change to browser assertions, profile ownership, library APIs or public task commands.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Reject hostile storage
  metadata before recursive work or allocation

  Recursive listing, walk, copy, remove and empty-directory operations require one valid direct-child name from every
  adapter. Record stores require consistent canonical path, parent and name fields. File records reject malformed or
  noncanonical base64 and advertised sizes that differ from the decoded length. Deno KV manifests are checked against
  configured part/count/size policy before acquiring pins or allocating part arrays. Existing malformed durable entries
  need application repair; these checks deliberately do not reinterpret their identity.

  Object adapter mapping options now also accept `maxListEntries`, with a default of 1,000,000 raw objects and prefixes
  per scan. Duplicate entries count. This budget is separate from the existing 10,000-page default, and inspection
  reports both in `adapter.limits`. Raise a budget explicitly for a legitimate larger namespace. Exhaustion rejects with
  `too-large`; it cannot certify absence or an empty directory.

  Windows host drivers refuse alternate data stream names and Win32 trimming/device aliases before I/O. Portable record,
  object and browser names retain their existing grammar. Host roots still require trusted permissions and symlink
  policy.

  ### Keep a move's source stable through its fallback phases

  An emulated move holds the facade's tree lock through copy and source removal. A participating writer queued during
  copy now runs after the source has been removed, so its new data survives. This coordination does not make the two
  backend commits crash-atomic or serialize independent backend writers. Materialized copy also rejects observed bytes
  above `maxBufferedWriteBytes` even when the adapter advertises a smaller size.

  ### Retain request deadlines through the acquired response body

  S3/Azure request deadlines and caller cancellation now remain active after headers. EOF, source errors and consumer
  cancellation retire the timer and reader. An unread body is actively cancelled when its caller aborts. An
  acknowledgement returned by an injected Fetch after an already observed abort remains readable for publication
  reconciliation.

  Control XML and error bodies have an 8 MiB observed-byte ceiling. XML is also limited to 64 nesting levels, 128
  attributes per element and 100,000 nodes, and tree traversal no longer recurses. These safety limits do not apply to
  file payloads. Oversized acknowledgements fail rather than certifying publication; applications should reconcile
  uncertain operations.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Wait for owned
  byte-stream retirement

  An aborted file write now waits for its acquired producer cancellation and reader release before reporting its
  terminal failure. Previously the wrapper could report an abort while native cancellation was still pending, and a
  second cleanup request could return before that cancellation completed. Internal byte consumers now join one
  retirement result.

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  await using files = createFileSystem(createMemoryAdapter(), { coordination: "local" });
  const controller = new AbortController();
  let cancelled = false;
  const source = new ReadableStream<Uint8Array>({
    pull() {
      controller.abort("stop this write");
    },
    cancel() {
      cancelled = true;
    },
  }, { highWaterMark: 0 });

  try {
    await files.writeFile("/report.bin", source, { signal: controller.signal });
  } catch (error) {
    if (!(error instanceof FileSystemError)) throw error;
    console.log(error.code, cancelled, source.locked); // aborted true false
  }
  ```

  When cancellation or reader release also fails, the filesystem error keeps its primary category, such as `aborted`,
  and its cause retains all independently observed failures. Equal-valued failures from separate actions are still
  separate events. Actual native EOF or read failure releases the reader without issuing a second cancellation that only
  repeats the stream's stored error. A caller-owned reader lock is never taken by operation cleanup.

  Streamed and async iterable write chunks must be genuine `Uint8Array` values, including when no signal is supplied.
  Invalid JavaScript chunks reject and retire the acquired producer instead of being silently skipped. Materialized
  `ArrayBufferView` inputs still use their raw byte range. Buffered fallback writes preserve their existing
  `maxBufferedWriteBytes` policy and await producer retirement before reporting `too-large`; the payload limit is not an
  RSS limit, and the completed buffer can coexist with retained chunk views.

  Cancellation remains cooperative. A Web reader's `cancel()` promise joins physical cleanup even when the Web stream
  closes pending reads earlier. An async iterator whose pending `next()` never settles cannot be interrupted merely by
  queuing `return()`. This change adds no arbitrary cleanup deadline. Applications do not need a new option or internal
  reader API; the internal reader and metrics owners share this lifecycle on their behalf.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep append and
  truncation on one mutable host file

  Streaming append with `truncate: true` previously opened an append-mode descriptor and then asked it to truncate. On
  Windows, that descriptor lacks the mutable-write rights required by the truncation operation, so bytes could be
  appended before the write rejected with a native permission error. A complete append without a signal also used a fast
  path that ignored the requested truncation.

  Node and Bun's delegated Node-compatible lane now acquire one mutable file for append with truncation. The driver
  reads that descriptor's EOF once, writes each chunk at the advancing cursor and truncates the same descriptor after
  input retirement. Complete bytes, empty input and streamed chunks use that owner with or without a signal:

  ```ts
  import { createNodeDriver } from "@okikio/opfs/driver/node";

  const driver = createNodeDriver({ root: "/trusted/cache" });
  await driver.writeFile("/journal.bin", new Uint8Array([1, 2]), { mode: "replace" });
  await driver.writeFile("/journal.bin", new Uint8Array([3, 4]), { mode: "append", truncate: true });
  console.log([...await driver.readFile("/journal.bin")]); // [1, 2, 3, 4]
  ```

  ```text
  acquire mutable file → capture EOF → partial writes → retire input → truncate same file → close
  ```

  The descriptor remains pinned to its file if the namespace path changes. Acquisition also creates an absent file
  exclusively; a competing creation is reopened for update once, preserving its existing bytes instead of clearing them.
  The same acquisition rule protects update-mode writes. Another disappearance or native admission failure rejects
  rather than starting an unbounded retry loop.

  Append with truncation requires cooperating writers, as it already does in the Deno lane. Another writer's later bytes
  can be overwritten by positioned writes or removed by the final truncation. Use the filesystem facade's cooperating
  path locks or application coordination when writers share a file. Ordinary Node append without truncation keeps native
  append mode. Cancellation prevents further admission and joins acquired cleanup; neither route promises rollback or
  durability.

  The controls exercise actual host bytes for absent and existing files, empty and multi-chunk input, direct bytes and
  streams, and live or absent signals. Additional controls force partial native writes, rename the acquired file while
  writing, retain a competing creation's prefix and inspect exact operation/close failures. These controls establish
  those scenarios when their native runtime lanes pass; formatting alone is not runtime or Windows proof.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Compare complete bytes
  with bounded failure evidence

  Benchmark preflights now compare visible byte length and every byte, so an equivalent `Buffer`, `Uint8Array` subclass
  or nonzero-offset view satisfies the same oracle. The comparison runs before sampling. Timing callbacks and expected
  payloads stay unchanged.

  Previously, a whole-array assertion also compared prototypes. A failed large-buffer assertion could format both
  complete arrays while reporting the error. The new failure retains the first differing offset and two scalar bytes, or
  the two lengths:

  The internal preflight accepts equivalent views and reports a useful first mismatch:

  ```ts
  expectBytes(Buffer.from([0, 255]), Uint8Array.of(0, 255), "read"); // passes
  expectBytes(Uint8Array.of(0, 17), Uint8Array.of(0, 255), "read"); // rejects
  // Error cause: { offset: 1, actual: 17, expected: 255 }
  ```

  The common native, provider and FUSE preflights and the layer-comparison workload use this boundary. Corruption at any
  offset, missing bytes and extra bytes still reject. A focused control checks every offset of an independently authored
  payload, a large tail mismatch, prototype variation and bounded failure evidence.

  An earlier native provider run reached the container's memory limit. This repair makes byte-oracle failure diagnostics
  bounded; it does not establish the cause of that kill, a performance gain, or a bound on a native client's
  allocations.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Share one abort signal
  across composed byte-stream layers

  Cancel a streamed host write through the filesystem API:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createNodeAdapter } from "@okikio/opfs/adapter/node";

  await using fileSystem = createFileSystem(createNodeAdapter({ root: "./data" }));
  const controller = new AbortController();
  const response = await fetch("https://example.com/export.bin", { signal: controller.signal });
  if (!response.ok || response.body === null) throw new Error("Export body is unavailable.");
  const writing = fileSystem.writeFile("/export.bin", response.body, { signal: controller.signal });
  controller.abort(new Error("The export is no longer needed."));
  try {
    await writing;
  } catch (failure) {
    console.log(failure);
  }
  ```

  The facade and native driver can both receive that signal. Previously, each byte-stream wrapper registered its own
  abort owner. A single caller abort during a held source pull could therefore produce an aggregate containing two
  filesystem abort failures. Its cause became another wrapper's failure rather than the caller's original reason, even
  when the native producer cancelled successfully. This also affected writes through actual mounted object storage.

  A live first-party reader chain now owns an exact signal once. Adding the same signal through the facade, driver or
  bounded materialization reuses the existing stream. Byte counters stay in the chain and continue observing admitted
  bytes. Coverage follows private, exact stream identities; matching error messages, matching reasons and stream-shaped
  objects cannot grant it.

  Reusing coverage retains the existing producer's error context. For example, writing a stream opened for `/source` to
  `/destination` with the same signal does not turn that producer's `read` abort into a second `write` abort.
  Destination failures still belong to the destination operation; the source's physical failure keeps its source path
  and operation.

  ```text
  caller signal → one byte-stream abort owner → native producer
                           ↑
                    byte observations
                           ↑
                   facade / driver reuse
  ```

  A different signal remains an independent cancellation owner, including when both signals carry the same reason.
  Likewise, an actual producer-read, cancellation, reader-release or listener-detachment failure remains observable
  beside the caller abort. Equal values, including `null` and `undefined`, do not collapse independent events. Calling
  native `AbortController.abort(undefined)` uses the platform's default abort reason; the error retains the actual
  `signal.reason`.

  Signal coverage expires when the owning chain starts retirement. A wrapper that has already completed at EOF cannot
  claim active cancellation coverage for a new operation. Unsignalled raw streams still receive byte validation and
  owned reader retirement. No public option or driver contract changes.

  Reader terminal observation and signal-listener setup now belong to the acquired reader's transaction. Setup refusal
  cancels and releases that reader; listener removal is attempted after the physical retirement promise is cached. A
  borrowed method which installs a listener and then throws cannot skip rollback, and a throwing removal cannot leave
  the terminal read pending. Independent cleanup failures remain ordered beside the setup or abort failure.

  Maintained controls use genuine native streams, held producer pulls, exact signal identity, intermediate observers,
  EOF and early retirement. They check actual cancellation counts and unlocked source readers before fixture rescue.
  Native method instrumentation exercises setup, detachment and release failures without replacing the underlying lock
  or cancellation semantics. This is an ownership correction, not a measured performance claim: repeated same-signal
  composition avoids another reader/listener wrapper, while a genuinely different signal retains its existing cost.
  Cancellation still joins the producer's real promise. A producer whose cancellation never settles has no invented
  interruption or deadline guarantee.

  A borrowed reader's `read()` refusal does not prove that its native producer stopped. The owner now uses actual
  `reader.closed` settlement for terminal proof, so a borrowed read method which throws or rejects before native reading
  still cancels and releases the acquired source. The same rule prevents a fabricated `done: true` result from skipping
  retirement while native `closed` is still pending. A method which starts native reading and then throws also retires
  that acquired reader; its real pending read settles through native cancellation.

  Stored read and closed failures are correlated only when the invoked method is the exact captured local native read
  capability. Borrowed and foreign read methods remain supported and are still invoked. When their failure and a native
  closed failure both occur, cleanup retains both observations without guessing from equal reasons. Those observations
  can describe the same physical source event; their presence does not certify two independent producer failures. This
  conservative distinction preserves an unknown method's actual refusal beside an independently errored source. Native
  method controls cover pre-effect refusal, a started native read, equal-valued cancellation/release faults and an
  unknown EOF result; genuine foreign-realm failure coverage requires the separate browser lane.

  Borrowed read-result fields now form one snapshot inside the pending read transaction. The owner reads `done` and
  `value` once and returns a fresh plain result, so a getter cannot escape through a later native pull or supply one
  value for validation and another for publication. A getter which aborts and then throws retains its later fault beside
  the actual abort while the source still cancels and releases. Synchronous byte observation also retains a later fault
  when the observer starts that same stream's retirement and then throws; the deferred cleanup owner consumes the fault
  without waiting on the pull which is already joining retirement.

  Delivery correlation applies only to an actual exact-native read or cancellation rejection. A successful read followed
  by a field-getter fault is a different observation, and a borrowed cancellation method which fails before native
  cancellation cannot certify delivery of an already-published source error. Unknown and foreign methods keep their
  conservative observation semantics. Maintained controls use real acquired native readers, actual source error state,
  reentrant getters and self-retiring observers, with resource receipts asserted before fixture rescue.

  A byte observer can synchronously abort the signal and then return its chunk. Each source-bound observation layer now
  checks the upstream owner's claimed terminal state before publication, so that chunk cannot escape after abort. The
  layer joins its immediate upstream owner's cached physical outcome and releases its own reader. Joining only the
  deepest producer would leave intermediate readers locked. An observer which aborts and then throws retains that later
  fault beside the already-claimed caller abort; retirement never waits on the active pull which is itself joining
  cleanup.

  Source binding requires the exact captured native `getReader` method invoked on the exact source. Borrowed acquisition
  can deliberately return another stream's reader. Such an acquisition stops inherited signal coverage and private
  upstream terminal propagation, while the actual reader still receives its own cancellation and release. Its bytes and
  EOF remain authoritative even when the original source's private owner has already failed. A layer's own signal still
  covers the reader it actually acquired. This distinction also prevents an unrelated native read or cancellation from
  marking an original source's equal-valued error as delivered.

  A source-bound native rejected read of an actual private owner error publication and the cached physical outcome refer
  to the same owned event. Cleanup uses that publication receipt once. Other read/acquisition methods retain their
  actual observations conservatively; equal reasons never grant correlation. Maintained controls include zero, one and
  thirty-two observation layers, synchronous abort followed by return or throw, equal-valued native cancellation/release
  failures, and borrowed acquisition from an unrelated native stream. They assert native locks and all intermediate
  readers before rescue. These controls and the separate genuine browser-realm lane cover different authority
  boundaries.

  Closed observation now needs its own native state receipt. The owner snapshots the declared `closed` accessor before
  invoking it, then uses the captured local native getter only as a branded identity probe. The declared promise must be
  that same native state promise and its invoked `then` must be the captured local native method. This probe neither
  substitutes another promise nor bypasses a borrowed getter or read method. Missing native proof keeps a valid borrowed
  capability usable, but a borrowed getter, replaced `then` or foreign capability cannot certify that the underlying
  native source stopped. A fabricated closed fulfillment therefore cannot skip cancellation of a live acquired reader.

  A proven native closed failure can correlate with an actual local native read failure or a source-bound private owner
  publication. Other closed failures remain separate observations, including a borrowed promise which rejects during
  reader release. Equal reason values never supply this proof. An unknown or foreign closed observation and read can
  still describe the same physical fault; preserving both reports uncertainty rather than certifying independent source
  errors. Direct source-bound native read or cancellation delivery has its own receipt and does not require a caller to
  observe `closed` first.

  The work returned by the declared closed subscription is also an acquired operation. A returned PromiseLike rejection
  starts retirement or remains alongside a primary which has already started retirement. Cleanup observes that work
  immediately and joins it after cancellation and reader release, so release-dependent subscription work can settle.
  Synchronous subscription refusal is retained once; a rejection callback followed by a separate throw retains both
  actual events. Returned work never certifies producer EOF. Native closed rejection caused only by releasing that
  proven native reader is excluded; an unknown declared closed rejection during release remains observable.

  This adds native identity checks and one observer-work receipt per acquired reader. No new measurement or performance
  threshold is claimed. Borrowed subscription work which never settles can hold cooperative retirement even after the
  reader has been released; the library cannot invent a way to interrupt that work. Maintained controls cover false
  closed fulfillment, proxy forwarding, native read/closed correlation, independently rejected observer children,
  release-dependent children, late declared closed rejection and equal-valued read/closed/child events. They assert
  actual cancellation, release and unlocked readers before fixture rescue; runtime and type gates assess these controls
  separately.

  Read and cancellation delivery also snapshot data-method provenance before declared access. A borrowed getter can
  release its receiver, acquire a different reader on the same source, delete itself and return a native method.
  Invoking that method on the old released reader can then reject independently of the original closed observation.
  Looking up the descriptor after that getter, or checking only that the source is locked again, would grant false
  correlation. Only an own exact native data method or the immediate local native prototype's exact data method grants
  this receipt; accessors and unknown prototype chains remain invoked and keep conservative observations. The closed
  accessor follows the same before-invocation rule, so deleting itself cannot turn borrowed effects into native state
  proof. Controls exercise release, reacquisition and self-deleting getters. They distinguish the actual acquired
  reader's retirement from a separate replacement reader deliberately retained by the fixture, and release that separate
  capability explicitly.

  Delivery eligibility is monotonic for an acquired reader. Before invoking an unknown accessor or borrowed read/cancel
  method, the capability gives up stored-event correlation. Restoring a native method later cannot restore that proof:
  the earlier effect may already have exposed or released the reader. The declared closed promise's `then` also needs
  native data-method provenance captured before access; a getter returning native `then` cannot grant native state
  authority. A never-observed `closed` adds no requirement to a direct pure native call. Controls restore instrumented
  local prototype getters and methods before a later public call, then check that an original private failure remains
  undelivered and that separate released-reader faults remain observable. Unknown prototype intermediaries cannot
  advertise a native descriptor as proof of their actual property lookup effects.

  Iterable byte inputs use the same cancellation ownership principle. A borrowed iterator result can expose fallible
  `done` and `value` getters, and even looking up `next` can run user code. Previously, a getter which cancelled the
  stream and then threw could lose its fault because cleanup tracked only the earlier `next()` promise. A getter which
  cancelled and returned could also cause another field access or an attempted late enqueue after cancellation.

  The iterable owner now reserves its pending transaction before `next` lookup. That transaction includes actual `next`
  settlement and one snapshot of each admitted result field. It checks cancellation after method lookup, settlement,
  `done` and `value`, so a terminal winner prevents another borrowed effect or byte publication. Actual EOF reads `done`
  only; an unused EOF `value` is not accessed and an already completed iterator needs no early-exit `return()`.

  ```text
  next lookup / call → actual settlement → done → live value → byte validation → publish
            │                    │           │        │
            └──────── cancellation owns admitted effects ────────┘
                                        ↓
                           return() + pending snapshot outcome
  ```

  Cancellation still attempts `return()` once and joins the admitted next/result transaction. It does not await the
  active pull which is itself waiting for cleanup. A late next rejection, or a getter which cancels and then throws,
  therefore remains in cancellation cleanup beside an independent `return()` failure. Equal values, including rejected
  `undefined`, remain separate events. Consumer cancellation itself closes the native read; its cleanup promise carries
  these actual retirement failures. A held arbitrary next or return promise remains cooperative and can keep cleanup
  pending; no deadline or interruption capability is invented.

  Finite controls cancel from method lookup, method invocation, `done` and `value`, with both return and throw outcomes.
  They check each admitted field once, no post-cancel field access, actual iterator return counts, late rejection
  retention and explicit consumer-reader release. Separate positive controls cover real EOF and a never-pulled iterator.
  This changes ownership and publication behavior without introducing a new public iterator protocol or a performance
  claim.

  A native identity probe can fail by returning a rejected promise as well as by throwing. Its actual promise is now
  observed immediately through the captured native settlement method, without looking up another borrowed `then`. A
  different probe promise grants no declared closed authority and adds no invented source failure to the operation. The
  caller's real read, declared closed and cleanup outcomes remain authoritative. Maintained controls retain exact native
  rejection objects and their event order rather than assuming that every platform uses the same error subclass for
  reader release; scoped descriptor instrumentation restores the complete original descriptor in `finally`.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Stop stalled upload
  input and preserve publication facts through cleanup

  Upload a native byte stream without buffering the complete file:

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const accessKeyId = Deno.env.get("AWS_ACCESS_KEY_ID");
  const secretAccessKey = Deno.env.get("AWS_SECRET_ACCESS_KEY");
  if (!accessKeyId || !secretAccessKey) throw new Error("S3 credentials are required.");
  const client = createS3Client({
    endpoint: "https://s3.amazonaws.com",
    bucket: "application-files",
    region: "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
    concurrency: 2,
  });
  const response = await fetch("https://example.com/export.bin");
  if (!response.ok || response.body === null) throw new Error("Export body is unavailable.");
  const receipt = await client.put("exports/current.bin", response.body);
  console.log(receipt.size, receipt.etag);
  ```

  Previously, a failed admitted part could remain detached while the pool awaited the next producer chunk. That could
  leave the write pending, emit an unhandled rejection, and prevent multipart cleanup. The operation now owns the
  ordered scheduler and the native input reader. Every mapper receives immediate terminal handlers; a real mapper
  failure stops input admission, interrupts the pending native read, and joins all admitted work. Consumer return has
  the same join obligation. It does not abort already admitted provider requests.

  ```text
  source order → at most one pending read → at most concurrency admitted/results
                           ↑                              │
                           └── actual mapper failure ─────┘
                                        │
                             native input interrupt
                                        │
                          join input + admitted work
                                        │
                      reader release + safe remote cleanup
  ```

  Completed results waiting for their turn remain inside the bound and are yielded in source order. Azure block lists
  therefore preserve bytes when network completion order differs. This keeps resident chunk/result counts bounded; it is
  an ownership and correctness guarantee, not a measured speedup. A custom async iterator with an uninterruptible
  pending `next()` cannot acquire this native-read guarantee merely by exposing `return()`.

  All streamed byte chunks must be genuine `Uint8Array` views with readable backing storage. Detached and currently
  out-of-bounds resizable views are refused; genuine empty views remain valid. Admission cannot prevent a caller from
  detaching or resizing borrowed backing storage after the check. Buffer, subclasses, offsets and cross-realm byte views
  are accepted. Strings, ordinary objects, DataView, other typed arrays and tag spoofs reject before they can silently
  publish an empty/truncated object. Read EOF/error is actual terminal evidence. Conversion failure cancels a readable
  source; release and cancellation failures remain independent, including repeated equal values.

  The rejection records actual observed events. A sole producer or cleanup reason stays exact, including `undefined` and
  `null`. Mapper-only failures remain an operation-owned `AggregateError`; independent source, mapper and retirement
  failures all remain inspectable. No error name, human message or aborted flag grants new cleanup/retry authority.

  S3 final publication records its own dispatch/refusal/unknown/acknowledged state. A foreign CommitError during staging
  cannot suppress required multipart abort. Conversely an owned unknown completion wrapped beside reader-release failure
  cannot grant abort, and a valid completion followed by release failure cannot become unacknowledged. Put and multipart
  copy use this state. Azure also derives known HTTP refusal from its actually returned response, rather than a foreign
  provider error class. No publication is automatically replayed.

  Deno KV's streaming lane uses the same interruptible input. Failed unpublished-generation cleanup and reader-pin
  release are retained beside the original operation fault. Repeated pin release joins one physical result; it cannot
  resolve while the first release is held or has failed. Only an actually acquired absent generation record allows
  idempotent missing-state cleanup. Lookup and schema failures stay visible, while the in-memory writer owner is always
  retired.

  Cancellation and provider SDK calls still require their real promises to settle. This adds no invented cancellation
  capability or timeout for arbitrary sources/mapper callbacks, and does not establish the cause of historical mapped
  Docker gateway connection timeouts.

  Multipart allocation now has the same ownership boundary. The client captures a validated `UploadId` before response
  retirement; a reader-release failure cannot erase that known remote allocation. Streamed put and multipart copy drain
  input/work and abort once, while direct `createUpload()` aborts a validated allocation that it could not successfully
  transfer. Cleanup uses a fresh bounded signal, and independent abort failure remains beside the original retirement
  failure. Missing, nested, repeated or unexpected allocation acknowledgements do not authorize a guessed identity.

  Materialized S3/Azure `put()` uses intrinsic byte admission too, so a genuine cross-realm `Uint8Array` no longer falls
  through to stream acquisition. S3's public `uploadPart()` and the internal materialized part/block routes validate
  readable backing before dispatch. Genuine empty views remain valid; detached and out-of-bounds views with the same
  reported zero byte length reject instead of silently uploading an empty value. Buffer, subclasses and offset views
  retain their exact bytes. This keeps the existing byte/stream union and raw request BodyInit contract; it adds no
  BufferSource redesign, automatic retry or measured speed claim.

  The scheduler also keeps iterator protocol completion separate from operation success. A rejected `next()` contains
  the complete joined input/mapper/retirement outcome. Closing that already-completed iterator returns native
  `done: true` instead of replaying the delivered failure. Otherwise consumers such as affected native `Array.fromAsync`
  implementations can repeatedly call `return()` after each rejection and spin without delivering the original error.
  Concurrent terminal calls during physical shutdown still join that real outcome; only later completed-protocol calls
  avoid its replay. Every `return(value)` awaits its own supplied value, and a rejected value or a later `throw(reason)`
  remains a fresh caller event. No original failure is erased, no cleanup is retried, and protocol completion is not
  proof that the earlier write succeeded. The discriminator bounds close attempts while checking the complete original
  failure independently.

  Body admission also validates the native readable branch before applying an optimization refusal. A plain object or
  `getReader`/`cancel` pretender no longer enters Azure disabled-block cleanup and creates a second synthetic
  cancellation error. Both clients inspect the native stream brand without reader acquisition or bytes; foreign native
  prototypes remain accepted where the runtime preserves the intrinsic native brand. A copied prototype which destroys
  the runtime brand is not evidence of cross-realm support; maintained browser controls use actual iframe realms.
  Azure's disabled real stream still awaits its one actual cancellation and retains an independent fault. S3's actual
  `delayedMultipart` true/false modes share this admission; there is no invented multipart-disable option. Polyfills
  without native Web stream slots are outside this byte/native-stream union, and raw request BodyInit is unchanged.

  Low-level `request()` uses the same native stream admission for one-shot replay and Fetch duplex. A native stream with
  a foreign prototype therefore still receives one attempt, including a retryable HTTP response. Azure Shared Key also
  requires its explicit `content-length`; a changed prototype cannot bypass that signing requirement. These checks do
  not consume the stream. The returned raw response still belongs to the caller.

  Materialized shared-buffer and resizable-buffer byte views now receive a fixed ordinary byte copy before provider
  hashing, signing and dispatch. Fetch BodyInit must accept the transmitted backing store, so genuine shared bytes must
  not become an uncertain publication solely because Deno refuses their original backing. Fixed offset views over clean
  local backing with its native prototype and no own metadata avoid this additional copy. Foreign, custom-prototype and
  own-metadata backing also receives a clean wire copy because hosts can inspect its ordinary properties. A copy from
  concurrently modified shared memory is not an atomic snapshot; the caller owns synchronization. This is a correctness
  cost at the wire boundary, not a claim that all borrowed input is immutable. Borrowed backing must keep its bytes and
  lookup shape valid and unchanged until settlement, without added properties or prototype changes.

  Byte-range metadata now has the same native authority as byte admission. A genuine `Uint8Array` can have its own
  `byteLength`, `buffer` or `byteOffset` property, and subclasses can replace `subarray` or iteration. Previously a
  readable two-byte view with a shadowed zero length could send two native bytes while S3 signed the empty payload,
  Azure prepared `content-length: 0`, and both clients returned a zero-size receipt. Chunking and buffered limits could
  also use that false length. Admission alone was therefore insufficient.

  The clients, byte owner, collector and chunker now capture the readable range through native getters and create a
  plain fixed-length byte view before counting, slicing, observing or signing. Clean local fixed backing stays borrowed
  without an extra byte copy. Shared, resizable, foreign, custom-prototype and own-metadata backing receives its clean
  fixed wire copy before limits, credentials and publication receipts, so a credential callback cannot resize the source
  and change the acknowledged size afterward. The copy is not a synchronization primitive for concurrent shared-memory
  writers.

  ```ts
  const bytes = Uint8Array.of(7, 8);
  Object.defineProperty(bytes, "byteLength", { value: 0 });
  const receipt = await client.put("shadowed.bin", bytes, { size: 2 });
  console.log(receipt.size); // 2: the native two-byte range owns length, hash and receipt.
  ```

  Materialized filesystem `ArrayBufferView` inputs keep their raw-byte range, including `DataView` and other typed
  arrays. Streamed chunks and materialized provider `put()` retain their narrower genuine `Uint8Array` contract; this
  adds no accepted input kinds. Native unreadable backing still rejects. The ordinary fixed view remains borrowed:
  applications must keep its bytes and backing valid while an operation uses them. These controls prove specific
  payload, limit and receipt behavior; they do not claim an immutable snapshot of all borrowed input or a measured
  performance gain.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Refuse corrupt SQL kinds
  and missing file fields before projection

  SQL-backed filesystem records have two kinds: `file` and `directory`. The db0/SQLite and Drizzle drivers now check the
  stored discriminator before choosing a projection. Previously, any value other than `directory` selected the file
  branch and was replaced with `file` before validation. An externally edited `kind = 'unknown'` row could therefore be
  opened as an ordinary file.

  File rows also require actual base64 data and a media-type string. An empty file uses `data = ''` with size zero; an
  unknown media type uses `media_type = ''`. SQL null or an absent field is refused instead of being converted into
  those valid strings. Directory rows keep their legitimate nullable file columns and do not acquire file requirements.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createSqliteAdapter } from "@okikio/opfs/adapter/sqlite";
  import { DatabaseSync } from "node:sqlite";

  const db = new DatabaseSync(":memory:");
  try {
    const adapter = await createSqliteAdapter({
      prepare(sql) {
        const statement = db.prepare(sql);
        const inputs = (values: readonly (string | number | boolean | null | undefined)[]) =>
          values.map((value) => value === undefined ? null : typeof value === "boolean" ? Number(value) : value);
        return {
          all: (...values) => statement.all(...inputs(values)),
          get: (...values) => statement.get(...inputs(values)),
          run: (...values) => statement.run(...inputs(values)),
        };
      },
    });
    await using fs = createFileSystem(adapter);
    await fs.writeFile("/empty.txt", new Uint8Array());
    console.log(await fs.readText("/empty.txt")); // a genuine empty file
  } finally {
    db.close(); // injected databases remain caller-owned by default
  }
  ```

  A direct driver read/list rejects malformed stored rows; the facade retains the original admission error as its cause.
  The operation does not rewrite the database. Repair the original row deliberately or migrate to a validated namespace.
  The maintained native scenarios mutate real SQLite persistence through both db0 and Drizzle's actual query builder,
  check get/list/facade refusal and unchanged stored rows, then perform explicit repair. Portable controls separately
  exercise malformed runtime discriminator values, missing/null file fields, genuine empty files and directories with
  nullable SQL columns. These are admission controls, not a claim that every SQL dialect or connector has been executed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Native cancellation controls
  now publish their readiness record only after its byte has been written and the file has closed. A final-path
  `writeFileSync()` first creates a file and then writes it. On Windows, the waiting parent observed that empty file
  between those steps and correctly rejected its bytes. The test had mistaken file creation for completed publication.

  The child now writes an exclusive private stage and renames it to the final marker within the same fixture directory:

  ```text
  empty private stage -> parent proves final marker absent -> approval directory
                      -> write byte -> close stage -> rename to ready.bin -> cancel child
  ```

  The control deliberately holds the stage empty until the parent approves publication, so an ordinary fast write cannot
  hide this case. After publication, the parent still requires the exact marker byte and the stage's absence. It then
  cancels the actual running child and checks the admitted stdout bytes, original cancellation reason, native exit and
  pipe close. The single finite readiness budget includes both phases; no elapsed-time assertion or additional retry can
  turn malformed published bytes into success.

  This is a fixture publication repair. Same-directory rename supplies a visibility boundary for the cooperating native
  fixture; it does not establish durable storage after a power loss or a security boundary against hostile writers.
  Library validation and native command capture contracts are unchanged.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Own the release fixture
  environment

  Release tests create private Git repositories, cached dependencies and registry doubles. Their child commands now
  start with a cleared environment and explicitly select platform lookup and locale settings plus fixture inputs. This
  makes an absent optional input stay absent: deleting the fixture archive digest can no longer reveal a digest
  inherited from an outer OPFS/RDF release run. Git redirection, runtime injection flags, provenance settings and
  inherited registry credential variables are also excluded unless a scenario explicitly supplies them.

  For example, an outer composed release can select its real OPFS archive while the fixture selects an intentionally
  malformed archive. The fixture must reach archive identity or export validation rather than reject an unrelated outer
  digest first:

  ```sh
  OPFS_SOURCE=../opfs \
  OPFS_TARBALL=../opfs/.release/npm/okikio-opfs-0.1.0.tgz \
  OPFS_ARCHIVE_SHA256="$(sha256sum ../opfs/.release/npm/okikio-opfs-0.1.0.tgz | cut -d ' ' -f 1)" \
  mise run check:versions
  ```

  A real-child control observes both absence and explicit overrides. An owned outer child receives deliberately foreign
  variables, then its inner fixture command must remove them. The test never changes the parent operating-system
  environment. Nested authored gates inherit the fixture's already-selected environment so they keep its registry
  doubles and owned temporary/cache paths. Production release selection, archive validation and upload guards are
  unchanged. The command above is a Unix example; the release fixture suite already excludes Windows because it uses
  POSIX tools. It tests release tooling rather than certifying provider behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Maintainer Linux and
  mounted-provider tasks now copy immutable inputs into their disposable containers rather than binding the maintained
  Git checkout. Keep using the same commands:

  ```sh
  mise run test:linux
  mise run test:clients
  ```

  Nested Docker mounts can expose a different owner for the checkout root while retaining the `.git` directory's owner.
  This made real release preparation fail Git's repository-ownership checks after otherwise successful Linux tests.
  Matching inner UIDs did not repair that daemon behavior. The new admission path consults Git only in the outer
  checkout and transfers an independently owned archive. It does not configure Git trust exceptions, thaw source or
  change the checkout owner.

  The archive contains the complete admitted source, installed dependencies and, for Linux, the manual Deno cache.
  Contained dependency aliases are rebased inside the copy; escaped aliases reject. Package-manager hardlinks remain
  valid inputs, but copied files never share physical hardlink storage. Exact path, kind, mode, bytes and alias guards
  run before and after workloads. Linux tests run as ordinary UID/GID 1000 against root-owned read-only inputs. FUSE
  retains privilege only inside its private client and freezes its copied tree with an internal read-only mount.

  The five Linux lanes, FUSE correctness oracles and benchmark workloads retain their behavior. Copies and hashes add
  setup work and temporary-disk use, which reports distinguish from timed library operations. New reports retain
  archive, worker and actual image identities under `.tmp/reports/linux/` and `.tmp/reports/fuse/`; a source mismatch or
  cleanup failure refuses success. Library APIs and consumer runtime requirements are unchanged.

  Windows host modes and UID/GID observations remain unknown rather than being presented as POSIX protection. Binary
  copying, archive header/alias controls, installed dependency retention and cancellation run on all hosts; host POSIX
  mode and link-privilege controls are explicit. Private Linux admission always checks bytes, kinds, links and ownership
  before establishing declared read-only modes. Directory aliases use contained owned junctions on Windows; file aliases
  require Developer Mode or symlink privilege and otherwise report that requirement. Portable streaming tar headers use
  the already locked Testcontainers archiver dependency, so the tasks no longer require the host's `env` or `tar`
  command.

  Private host staging now stays owner-writable, while the Linux archive still declares and enforces read-only modes.
  Disposal checks the acquired canonical root and observable root/ancestor identity before native recursive removal; it
  never chmods or traverses substituted borrowed roots. A replacement refuses cleanup and retains the failure.
  Descendant aliases are unlinked without acquiring their outside targets. Repeated close calls retain the same promise.

  Windows Bun staging now uses the native canonical-path API for roots, ancestors and contained aliases. Its promise API
  could report a volume root as `C:` instead of the absolute `C:\`, so valid private-directory acquisition failed before
  copying began. The tasks now require absolute native results throughout admission. They retain ancestor identity
  checks, exact file kinds and bytes, contained aliases and guarded cleanup; no drive-root exception or Windows test
  skip is added. A volume-root behavioral control runs on every host. Existing maintainer commands and library APIs are
  unchanged.

  Runtime identity is observed by a copied native shell supervisor after the actual Node, Bun or Deno process starts and
  before its worker imports library behavior. The worker publishes its PID and nonce in a private physical gate; the
  supervisor binds that readiness to its launched child, live parent and process starttime. It records raw proc status
  and NUL-preserving launch/runtime argument bytes. Root admission requires UID/GID zero with only CHOWN
  effective/permitted; ordinary execution requires all four UID/GID values of 1000, zero
  inheritable/permitted/effective/ambient sets and NoNewPrivs=1. The bounding set remains CHOWN for both roles; it is
  not claimed to be zero. The supervisor verifies the live process again before approval and before each retirement
  signal. Gate and journal identities are rechecked before use or removal. Readiness and approval bytes are finite and
  exact.

  Deno never reads protected proc files or gains allow-all for this evidence. Its only extra read/write authority is the
  acquired temporary handshake directory. The supervisor and handshake module are independently transport-hashed before
  loading, alongside the worker and receipt; they are also retained as preparation input hashes. The images provide
  native sh, stat, chown, sha256sum, cat, head, wc, od, cmp, chmod, mv, rm and sleep. Native startup admission is
  limited to 30 seconds; post-approval completion and uncooperative wait are bounded by the caller command and
  exact-container cleanup deadlines, not by a claimed shell guarantee. Child exit, supervisor rejection and independent
  cleanup faults remain separate observations. The gate is a trusted-worker provenance boundary, not a hostile
  concurrent filesystem sandbox.

  The exact supervisor path now has an LF checkout attribute so Windows Git cannot convert its admitted shell bytes to
  CRLF. Retirement distinguishes the original `preCleanupExit`, actual `cleanupExit`, and post-cleanup `finalExit`. A
  changed owner refuses removal and records `cleanupExit: null`; cleanup failure or refusal returns 74 without hiding
  the original failure. The native CLI's actual status remains authoritative, and inert upstream attributes stay
  unchanged.

  Privileged FUSE pure source admission remains explicit and separate from ordinary Linux test execution.

  Transport archives keep directory headers at owner-only `0700` while the unchanged admission manifest declares final
  `0555` directories. This allows extraction to populate every descendant without DAC override, even when
  root/descendant headers are noncontiguous and tar restores a directory early. Root admission checks complete bytes,
  kinds, contained links and owner before applying and verifying final manifest modes. These temporary transport
  permissions confer no access to maintained host paths and do not weaken ordinary-user read-only inputs. Independent
  tar-header controls preserve exact child/receipt bytes and final manifest values; actual CHOWN-only extraction remains
  a separate Linux proof.

  Failed Linux commands now retain their actual exit and independent binary diagnostics before the task raises an error.
  Each invocation writes `call-NNNN/stdout.bin`, `stderr.bin` and `metadata.json` below its acquired run report,
  including bootstrap rejection and exact-container cleanup. Previously a failed CLI embedded decoded output in an error
  message, and the lane journal kept only the outer stack; the useful cause disappeared from that journal.

  For example, an actual child exit 9 with complete pipe capture remains failure. A quota or report-write fault is a
  separate observation and cannot replace that exit. Each pipe admits at most 16MiB; overflow retains the prefix and
  refuses success. Deadline or cancellation kills only the acquired CLI. A finite drain grace never turns forced pipe
  closure into EOF or claims that a daemon-side container was removed. Both raw writes and metadata are attempted
  independently, and original structured causes survive in the outcome. Report acquisition happens before the first CLI;
  if it fails, no durable command evidence is claimed. The existing Linux commands, ordinary runtime authority, exact
  owned-container cleanup and benchmark workloads remain unchanged.

  FUSE now uses the same bounded native collector for source admission and Docker image inspection. Its acquired report
  root exists before the first native command; raw files and call metadata are retained before success or failure is
  returned to the caller. Progress saves also verify the original independent metadata file before overwriting it.
  Recursive admission, workload and cleanup causes remain visible when a journal write fails. Testcontainers exec
  observations retain their decoded output and actual exit code separately, including failed extraction and copied-tree
  checks; they do not claim raw pipe capture or EOF. Failed benchmark-output reads also refuse validation, after both
  output files and the progress journal are attempted, even if the returned text looks valid. Mounted correctness and
  the 16-case benchmark are unchanged.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Refuse native Fetch
  stream coercion before signing or dispatch

  A genuine browser stream can be accepted by the library while the runtime's native `Request` converts that stream to
  text. A request that then sends `[object ReadableStream]` has neither the caller's payload nor its declared byte
  length. Default raw S3 and Azure requests now check native Request stream admission before credential callbacks or
  dispatch. The check creates one private closed stream, observes that Request retains that exact body without inventing
  a text Content-Type and caches the result for the current constructor pair. Importing or constructing a client does no
  probe work and the check opens no network connection or reader on caller input.

  For a stream upload, use the public bounded upload path:

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const client = createS3Client({
    endpoint: "https://s3.example.com",
    bucket: "assets",
    region: "us-east-1",
    credentials: { accessKeyId: "application-key", secretAccessKey: "application-secret" },
  });
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([17, 31]));
      controller.close();
    },
  });
  const receipt = await client.put("payload.bin", source, { size: 2 });
  console.log(receipt.size); // 2; put() sends bounded byte bodies.
  ```

  ```text
  raw request + default Fetch → native stream admission → credentials → one dispatch
                              ↘ unsupported TypeError; caller retains input
  public put(stream)         → bounded byte parts → ordinary materialized dispatch
  ```

  An explicitly injected `fetch` remains a transport capability supplied by the application. It can consume raw stream
  bytes independently of native Request support; it also owns reader retirement and its network semantics. Raw streams
  remain one-shot and are not replayed after a retryable response. The library does not replace an unsupported raw
  stream with an unbounded buffer. Azure Shared Key raw streams still require their explicit Content-Length.

  The native check establishes constructor admission, not cloud interoperability, CORS permission or network streaming
  support. Browser controls distinguish unsupported defaults from capable custom transports with real iframe streams,
  exact payload bytes and input ownership counts. Available native-default realms still consume native Request bodies.
  OPFS byte controls also use the package probe before root acquisition and retain explicit absence evidence instead of
  assuming every browser profile permits storage. Runtime test results must accompany these claims; a formatted fixture
  does not prove a live cloud or an unavailable native capability.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep request rejection
  and caller abort as observed events

  Request cancellation used to omit a rejection when its value equalled `signal.reason`. That equality can describe
  native Fetch forwarding the caller's reason, or two authored events that happen to throw the same value. It cannot
  establish which event occurred. Request preparation now has an attempt-owned abort token. If cancellation wins while
  preparation is pending, it keeps its exact scalar reason and cannot dispatch an HTTP request. If preparation wins by
  rejecting, that operation remains primary. Only the attempt's own timeout winner can authorize preparation replay.

  A concrete Fetch rejection and an observed caller abort now remain two observations, even when Fetch forwards the same
  reason. This records what happened without claiming two independently caused failures. For example, this complete
  injected-transport example performs no network work:

  ```ts
  import { sendRequest } from "@okikio/opfs/request";

  const caller = new AbortController();
  const reason = new Error("Stop this request");
  try {
    await sendRequest(async (signal) => ({
      input: new URL("https://storage.example/object"),
      init: { ...(signal === undefined ? {} : { signal }) },
    }), {
      signal: caller.signal,
      replayable: false,
      fetch: async () => {
        caller.abort(reason); // actual caller event
        throw reason; // actual transport rejection
      },
    });
  } catch (failure) {
    if (!(failure instanceof AggregateError)) throw failure;
    console.log(failure.errors[0] === reason, failure.errors[1] === reason); // true true
    console.log(failure.cause === reason); // true: the operation remains primary
  }
  ```

  An additional observer or response-retirement fault stays additional evidence; it does not become clean cancellation.
  Borrowed aggregates remain nested. Applications that compared every Fetch cancellation directly with `signal.reason`
  should retain the operation's aggregate rather than discard an entry by value. Private integration metadata binds
  composed cancellation observations to the exact caller signal and records whether abort, operation, or an earlier
  attempt deadline was primary. It adds no public policy flag and does not infer causal independence or traverse
  borrowed errors.

  Uncooperative signing or credential callbacks can continue internally after cancellation; their observed eventual
  result cannot publish a request. The retry engine still owns abort during backoff, outside an active attempt. Its
  scalar result is not presented as a tagged concrete Fetch rejection. Raw response ownership, response body retirement,
  nonreplayable requests and ordinary retry policy remain unchanged. Authored controls cover equal-valued events, scalar
  winners, borrowed provenance and additional observer faults. Real native Fetch propagation and emulator cancellation
  remain separate runtime gates; this entry does not claim those gates or a performance result from the source change.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep a failed KV
  transaction beside a failed outcome inspection

  A KV transaction can apply even when its acknowledgement is lost. The library inspects the same immutable generation,
  part or pin identity before deciding whether the operation actually completed. Use the driver normally; inspect its
  cause when transport and inspection both fail:

  ```ts
  import { createDenoKvDriver } from "@okikio/opfs/driver/deno-kv";
  import { createFileSystem } from "@okikio/opfs";
  import { createRecordAdapter } from "@okikio/opfs/adapter/record";

  const db = await Deno.openKv("application.db");
  const driver = createDenoKvDriver(db, { partition: "always" });
  const fs = createFileSystem(createRecordAdapter(driver));
  try {
    await fs.writeFile("/snapshot.bin", Uint8Array.of(17, 31));
  } catch (error) {
    console.error(error); // Includes actual operation and independent inspection failures.
    // Do not assume this means that a dispatched mutation never applied.
  } finally {
    const failures: unknown[] = [];
    try {
      await fs.close();
    } catch (reason) {
      failures.push(reason);
    }
    try {
      db.close();
    } catch (reason) {
      failures.push(reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Facade and owned database retirement failed.");
  }
  ```

  Previously, a second failed KV read could replace the original commit rejection during writer admission, immutable
  part mutation, pin renewal, reclamation, or tombstone removal. These boundaries now retain both actual events in
  order. An inspection failure is not proof that the mutation failed to apply. Successful inspection of the known
  applied state still reconciles the lost acknowledgement without a false error. Removal requires an actually acquired
  absent value and absent versionstamp; inconsistent state is a visible inspection failure.

  ```text
  actual commit rejects → inspect the same identity
                            ├─ applied state → acknowledge
                            ├─ unchanged state → original commit reason
                            └─ inspection fails → [commit reason, inspection reason]
  ```

  The two reasons remain separate even when both are `undefined`, `null`, or the same object. Only library-created
  composition records grant primary-error diagnostic provenance; a borrowed aggregate cannot authorize publication or
  reclamation. An acknowledged inspection does not replay the transaction or change its CAS fences.

  Namespace initialization keeps its explicit `maxRetries` attempt budget. It can acknowledge a lost create response
  after acquiring and validating the existing policy. When inspection fails, prior commit failures remain visible.
  Exhausting the budget still reports deliberate admission failure, with each failed attempted commit retained beside
  it. This adds bounded diagnostic storage proportional to that configured budget, and no extra unbounded retries or
  background work.

  A failed commit whose boundary performs no inspection continues to report its sole original rejection. Admission
  conflicts still use their existing finite retry budgets. These changes do not establish that every failed transport
  request was unapplied, and callers must continue to treat uncertain durable state conservatively.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Provider benchmark
  preflights now keep the observer's loopback listener separate from the fixture's upstream address. Use the same tasks
  from a workstation or an owned Docker runner:

  ```sh
  OPFS_PROVIDER_VERIFY=1 mise run bench:providers
  mise run bench:providers
  ```

  The parent task starts SeaweedFS and Azurite through Testcontainers, passes their selected endpoints to Node and Bun,
  and releases the services after both programs finish. Inside a Docker runner, those endpoints can use the Docker
  gateway instead of `localhost`. The previous observer rejected that valid fixture route before any publication
  preflight, so a full release preparation could fail after its other correctness gates passed.

  ```text
  untimed SDK/client -> observer at 127.0.0.1 -> fixed caller-owned fixture endpoint
  actual timing      -----------------------> original fixture endpoint
  ```

  Only the observer listener must be loopback. Forwarding retains one fixed HTTP hostname and port, literal request
  paths, Azurite's account path, signed Host headers, two-way backpressure and cancellation. A Host header naming
  another server cannot change that destination. URL userinfo, query and fragment are rejected before listener
  acquisition instead of being silently discarded. No extra proxy hop enters the timing samples.

  This is a private benchmark transport, not a production proxy or a network ownership/security certificate. The fixture
  parent owns the selected endpoints and explicit development credentials through cleanup. Admission of a gateway-shaped
  URL proves the address policy only; actual provider requests, receipt identity, exact bytes and cleanup must still
  pass. Existing request-count, acknowledgement, stream lifetime and failure oracles remain in force, including the
  64-call bound and 30-second operational watchdog. These budgets do not establish a latency target or live AWS/Azure
  conformance.

  Fixture retirement also keeps one terminal promise. A second close cannot report success while the first stop is still
  pending or failed. If an endpoint lookup or constructor fails after both containers were acquired, both are stopped in
  reverse order. Every stop is attempted; the original startup reason and each independent cleanup failure remain
  observable. The controlled resource tests do not substitute for actual Testcontainers cleanup evidence.

  Testcontainers values now load only when the parent starts an actual provider acquisition. Reading fixture constants
  or using the controlled ownership seam does not run SDK host/Docker configuration discovery. The Deno ownership
  controls keep their existing permissions; no system-inspection grant or skipped control is added. Actual provider
  factories use the same SDKs, images, readiness checks and fixed development credentials before timed workloads begin.

  Direct untimed setup and byte checks now emit short structured phase records on stderr, with fixture origins only. A
  start record identifies the pending operation; pass records successful return; fail retains bounded original causes.
  The actual operation result or rejection remains authoritative, and an independent recording fault cannot replace it.
  Native Mitata JSON stays on stdout. No requests, retries, timers or transport options are added, and timed callbacks
  are unchanged. An observed preflight can pass before a later direct request fails; keep those boundaries separate
  instead of calling a partial attempt a completed measurement. Fresh successful probes did not establish a general
  network cause for the earlier direct Fetch connection timeout.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Test cancellation after
  the provider accepts a part

  The real-provider cancellation scenario first writes an old object, then starts a streamed replacement with one part
  and a stalled producer. A successful part response for that exact object triggers caller cancellation. The scenario
  checks that the producer was cancelled once and unlocked, the old bytes remain complete, and S3 has no unfinished
  multipart upload for the key.

  ```text
  seed old bytes → begin streamed replacement → provider accepts one part → caller aborts
                                                                    ↓
                                                 await upload and producer retirement
                                                                    ↓
                                           compare old bytes and inspect multipart state
  ```

  Previously a five-second rescue started before the initial write. A slow setup or a legitimate large-part transfer
  could consume that budget, and the rescue closed the producer normally. That mixed a timing assumption with the
  cancellation contract. Setup now finishes before the upload owns its 60-second operational watchdog. Expiry aborts
  with a distinct failure and waits for actual upload settlement; it cannot manufacture normal EOF or certify successful
  cancellation. The outer runner remains responsible for terminating an implementation that never settles after abort.
  This budget protects the test run and does not define a provider latency target.

  A failed part response, an unrelated key, a seed write or multipart creation cannot trigger the cancellation oracle.
  Manual-alarm controls cover actual source cancellation and delayed reader retirement, refusal of an operation that
  ignores abort, original rejection identity, and independent deadline, operation and timer-retirement failures. The
  same TypeScript controls run through the maintained runtime test tasks.

  This changes test ownership rather than publication retry policy. An opaque Fetch failure during the initial PUT still
  has an unknown publication outcome, because entering Fetch does not reveal whether the service committed the write.
  The library retains that cause and does not automatically replay the PUT. A fresh provider run and a successful
  focused control do not turn an earlier failed preparation into a successful one, or establish full live-cloud
  conformance.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Retire internal provider
  responses before an operation returns

  Typed S3 and Azure operations now own the complete lifetime of responses that they keep internally. For example, a
  missing-object DELETE can return an XML error body even though `delete()` treats HTTP 404 as already removed. That
  body must be retired before the operation returns; the caller receives `void` and has no response to release.

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const objects = createS3Client({
    endpoint: "https://storage.example.com",
    bucket: "reports",
    region: "us-east-1",
    credentials: { accessKeyId: "APPLICATION_KEY", secretAccessKey: "APPLICATION_SECRET" },
  });

  await objects.delete("already-removed.bin"); // Its accepted 404 response is retired internally.

  const response = await objects.request({ method: "GET", key: "report.bin" });
  try {
    // A raw request transfers the response body to you.
    console.log(await response.text());
  } finally {
    if (!response.bodyUsed) await response.body?.cancel();
  }
  ```

  The same ownership applies to headers-only upload acknowledgements, staged blocks and parts, metadata and copy-source
  responses. An unused body is cancelled rather than materialized, so an unexpected proxy payload does not require an
  unbounded buffer. XML publication acknowledgements still require the entire body to parse successfully before they can
  confirm success. An explicitly terminal read is not cancelled a second time. Successful `get()` streams and raw
  `request()` responses retain their existing caller-owned lifetime.

  Whole XML/error text now has an explicit native reader owner. EOF or a settled stream error establishes terminal
  consumption; `bodyUsed` alone is not that proof. This matters on Deno, where an already errored `Response.text()` can
  reject before marking the body used. The owner preserves the HTTP error and original stream cause without reporting
  the same read fault again as disposal. Each read attempts to release its acquired lock and retains any release fault.
  A conversion failure while the source is still readable instead awaits cancellation, retaining independent
  cancellation and lock-release faults.

  A body partly read by a previous reader still needs cancellation after that reader releases its lock. A used-body flag
  cannot substitute for EOF. An injected response whose reader remains borrowed instead refuses retirement; the
  operation leaves that outside reader untouched and retains any independent acknowledgement failure first.

  UTF-8 still uses replacement decoding and removes exactly one initial BOM, including when multibyte characters or the
  BOM cross chunk or empty-chunk boundaries. Incremental decoding preserves BOMs first, then the completed text removes
  only its first decoded BOM. A second or middle BOM remains data; invalid or truncated UTF-8 retains replacement
  characters. This common path avoids the different streaming BOM behavior observed in the supported runtimes. XML
  parsing still materializes complete text and has no new payload-size limit. Header-only cleanup continues to cancel
  without reading an arbitrary provider/proxy payload. A started internal text read is drained before its callback's
  outcome is returned, including early callback failure; independently observed callback and read events remain present
  even when they throw the same object.

  Only a read fault delivered before its callback settles can classify that callback's outcome. A callback that starts
  text reading, installs a detached rejection handler and returns a header acknowledgement still leaves the read owned
  by the operation. A later handler can observe the fault but cannot turn that early acknowledgement into success.

  Publication and retirement are separate terminal obligations:

  ```text
  dispatch once → classify provider acknowledgement → retire unused response body → return receipt
                           │                                  │
                 unknown outcome after loss          retain disposal failure
  ```

  A disposal failure after a valid acknowledgement is returned as the actual disposal fault; it is not converted into an
  unknown publication outcome or used to replay the write. If acknowledgement processing and disposal both fail, an
  `AggregateError` keeps the classified operation failure first and the original disposal failure second, with the first
  as its cause. Thrown `undefined` and `null` remain distinct from successful settlement. The operation waits for actual
  body retirement before returning, including a delayed underlying cancellation.

  Intermediate retry responses are also owned: the next attempt starts only after retirement succeeds. Independent
  disposal failure refuses retry and retains the HTTP retry marker with the cleanup fault, even when the attempt's
  signal expires during disposal. A received HTTP response is not additionally counted as a rejected Fetch. Provider
  error-body read or XML parse failures enrich `S3Error.cause` and `AzureError.cause` while HTTP status and available
  service identity remain primary; malformed proxy content does not invent a service error code. A custom Fetch stream
  must settle its underlying cancellation; this change does not add a separate disposal timeout.

  The request layer also keeps ownership when an injected `RequestMetrics` observer throws. A response observer failure
  retires the acquired response before rejection. A Fetch failure followed by a rejected-observer failure keeps the
  Fetch reason first; a terminal failure followed by a failure-observer fault keeps the prior reason first. Each
  independent fault remains present even when a callback throws `undefined` or `null`. Observers cannot authorize
  another Fetch, and no observer fault is counted as a new transport failure.

  Retry permission comes from the current attempt's actual response, transport rejection, or owned preparation deadline.
  A credential callback or observer that rethrows a retained retry error from an earlier request cannot borrow its retry
  permission. External errors keep their original identity; only transport reasons created by this request are
  unwrapped. This protects custom instrumentation and credential sources without changing ordinary publication's
  single-attempt rule. Live caller cancellation retains the native `AbortSignal.reason`, including an explicit `null`.
  If a create or Fetch operation settles with a different fault while cancellation is also observed, both reasons remain
  present and no retry is admitted. Observing an aborted signal does not replace an independently settled failure.

  The controls include accepted missing deletes, S3 part ETags, Azure streamed blocks and URL-copy blocks,
  acknowledgement versus disposal failures, and raw response/stream transfer. These ownership fixes do not establish the
  cause of the separately observed Docker gateway connection timeouts, change publication retry policy, or certify
  live-cloud behavior.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Container ownership
  regressions now compare the physical resources that each fixture actually acquired. The private Linux runner starts
  children with a `077` umask, so `mkdir(path, { mode: 0o755 })` can create a `0700` directory. A previous test
  correctly observed refused cleanup and retained bytes, then failed because it expected the requested creation mode
  instead of the mode the OS established.

  The preservation scenarios now record native device, inode, owner, full mode, link count and size before the attempted
  cleanup. They compare those independently acquired values afterward and check binary sentinels containing zero and
  non-UTF-8 bytes. The admission-failure case also requires the original error object as both the first aggregate member
  and cause, plus a distinct cleanup error that identifies the acquired original and replacement directory. A missing
  sentinel, changed mode, replaced inode or lost primary error remains a failure.

  An exact permission requirement belongs to fixture setup. The attestation scenario explicitly establishes `0700` on
  its new directories before comparing their owners and modes. The guard must reject the replacement because its
  physical identity changed while leaving that replacement and its approval bytes intact.

  Run the maintained native controls with the existing Deno permissions and without type checking:

  ```sh
  deno test --no-check --allow-run --allow-env --allow-read --allow-write \
    tests/container.test.ts tests/attest.test.ts
  ```

  The same test sources run in the Node and Bun compatibility suites and the isolated Linux lanes. The runner keeps its
  private umask, exact archive validation and independent cleanup checks. This change concerns validation evidence; it
  does not alter storage APIs, production permission policy or performance guarantees. These cooperative native identity
  observations do not create an atomic boundary against hostile concurrent filesystem mutation.
- [3ad5489](https://github.com/okikio/opfs/commit/3ad5489f1041141d24df2c70a96b771bfd34aefa) Fix wrong bytes in OPFS
  files on WebKit when the data is a view into part of a larger buffer. WebKit 27.2 (the build in Playwright 1.65.1)
  writes such a view from the start of its buffer instead of from the view's own offset. Before this release, an OPFS
  write of `subarray()` output, or of any view with a nonzero `byteOffset`, could store the wrong bytes in Safari
  without an error.

  ```ts
  import { createOpfsDriver } from "@okikio/opfs/driver/opfs";

  const driver = createOpfsDriver(await navigator.storage.getDirectory());
  const packet = Uint8Array.of(99, 4, 5, 99);
  await driver.writeFile("/payload.bin", packet.subarray(1, 3), { mode: "replace" });
  console.log(await driver.readFile("/payload.bin"));
  // Before, on WebKit: Uint8Array [99, 4]
  // Now, everywhere:   Uint8Array [4, 5]
  ```

  The OPFS driver now copies a view that does not cover its whole buffer before it reaches the native writable stream.
  This applies to `writeFile`, `writeStream` and positional writes through `openWritableFile`. The copy costs one pass
  over the written bytes, and only for partial views; a `Uint8Array` that owns its whole buffer is still passed without
  a copy, on every engine.

  `openSyncFile` returns the browser's own `FileSystemSyncAccessHandle`, and the library does not mediate its writes.
  This release does not change that handle and has not measured its behavior on WebKit.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Read cancellation
  results without discarding independent failures

  Streamed S3 and Azure writes stop input admission, wait for admitted parts or blocks, and retire the source reader
  before rejecting. Their terminal error depends on where cancellation is actually observed. A producer read can reject
  with the exact caller reason; an admitted provider operation can reject first and remain in the operation-owned pool's
  `AggregateError`. The client preserves that aggregate even when it has only one error.

  ```text
  successful part HTTP response → caller aborts → owned response retirement
                                        │                    │
                             next input read rejects   part mapper rejects first
                                        │                    │
                                 exact input reason    pool aggregate of mapper faults
  ```

  At concurrency one, the pool waits for that part's retirement before asking for another input chunk. Cancelling the
  Fetch response can therefore reject the part mapper before the producer performs another read. This is an observed
  operation failure, not permission to replace the result using an aborted signal flag.

  The provider cancellation controls now require the exact caller signal to be aborted. They recognize its exact reason,
  or one direct pool aggregate containing that sole failure. A request-owned observation can also record that concrete
  Fetch rejected with the forwarded caller reason while that same request observed the signal's abort. The fixture
  accepts that exact signal-bound Fetch tuple only when it has no extra observer or retirement failures; one pool
  envelope can retain it unchanged.

  ```text
  Fetch rejects with caller reason + exact signal abort observed
                           │
          request keeps both observations in its failure
                           │
        optional one-member pool envelope keeps that failure
  ```

  This does not infer two independent causal origins or discard either observation. Preparation or deadline failures,
  another signal, borrowed lookalike tuples, empty or nested pool envelopes, unrelated causes and extra faults remain
  failures. Even an extra observer or retirement fault equal to the caller reason is still another event. An inactive
  signal cannot certify a cancellation merely because its default reason is undefined. The tests capture the upload's
  actual rejected result immediately, drain it in teardown and avoid reporting the same consumed failure a second time.
  A successful undefined result cannot be mistaken for a thrown undefined reason.

  Deterministic controls hold response retirement open after part acknowledgement. They require the write to remain
  pending, then verify its actual mapper aggregate, source cancellation and lock release, no final publication, and S3
  multipart abort. Real provider controls still require a successful part response, unchanged previous object bytes and
  no remaining S3 multipart upload. The watchdog never manufactures EOF or retries a publication. This documents
  existing error ownership; it does not flatten provider errors or establish the cause of mapped Docker gateway
  connection timeouts. Additional controls use actual injected Fetch cancellation and actual pool mapping, while
  negative records require wrong signals, preparation/operation mismatches, borrowed metadata and equal-valued extra
  faults to be refused. These authored controls do not replace exact-source Node, Deno, Bun and real-provider execution.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Reject damaged KV
  partitions before delivering bytes or publishing a patch

  Deno KV files use immutable byte parts and a small manifest that fixes each part's position. A shortened part must not
  shift the next part into that position. Previously, streaming reads could report success with too few bytes, and a
  patch could copy a shortened predecessor into a new generation. Checking only the complete byte count also missed a
  shortened part followed by an oversized part with the same total length.

  Every partition read now validates the exact expected length before delivering its bytes. Whole-record reads, byte
  ranges, streams, append, and update share that rule. The manifest must also declare the part count implied by its
  logical size and part size. Invalid manifests reject before reader pin acquisition. Invalid parts reject with the
  `unknown` filesystem category, release the read's pin, and leave the original logical entry in place when a patch
  fails.

  ```text
  manifest: size=4, partBytes=2, parts=2
             |
             +-- part 0: [1]       -> reject: expected two bytes
             `-- part 1: [2,3,4]   -> equal total cannot repair the wrong boundary
  ```

  Normal immutable insertion does not produce these shapes. The controls deliberately modify the driver's private
  `${prefix}:v3` database namespace to model damaged storage or an external write. Applications must reserve that
  namespace for the driver. Length validation detects malformed layout; it is not a cryptographic integrity check and
  cannot detect a same-length byte substitution.

  Use the existing API normally. A read failure is evidence to inspect or restore the stored file, not permission to
  replay a write automatically:

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createDenoKvAdapter } from "@okikio/opfs/adapter/deno-kv";

  const db = await Deno.openKv("application.db");
  const fs = createFileSystem(createDenoKvAdapter(db, { prefix: "documents", partBytes: 48 * 1024 }));
  try {
    await fs.writeFile("/report.bin", new Uint8Array(100_000));
    const finalByte = await fs.readFile("/report.bin", { at: 99_999, length: 1 });
    console.log(finalByte[0]); // 0; only the overlapping physical part is read.
  } finally {
    const failures: unknown[] = [];
    try {
      await fs.close();
    } catch (reason) {
      failures.push(reason);
    }
    try {
      db.close();
    } catch (reason) {
      failures.push(reason);
    }
    if (failures.length === 1) throw failures[0];
    if (failures.length > 1) throw new AggregateError(failures, "Filesystem and database retirement failed.");
  }
  ```

  Valid empty files retain their single empty part, and a final partial part retains its exact remaining length. Ranges
  still fetch only overlapping parts. Validation adds constant arithmetic and a byte-length comparison per fetched part;
  it adds no provider requests, no full-file buffering, and no background work. These are source-level costs, not a
  measured performance claim.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Native command regression
  controls now separate cold runtime admission from the behavior they test. Run the same portable contracts through the
  repository tasks:

  ```sh
  mise run test
  mise run test:node
  mise run test:bun
  ```

  A success control previously allowed only ten seconds for a new runtime to start, write its binary sentinels and exit.
  On a constrained Docker runner, it could observe a null exit code before the expected-status assertion. The assertion
  ran before the command record was written, so the failed test did not retain enough facts to distinguish a deadline
  from another native status. That failed attempt remains a failure; these changes do not establish its missing cause.

  The positive controls now use a finite 180-second operational budget. Cancellation first waits for a physically
  written marker, with a 170-second readiness budget and time left for child retirement. Native controls also supply an
  outer per-test runner budget longer than their child and cleanup lifetimes, rather than relying on a shorter Bun CLI
  default. A child that has already settled without that marker fails admission immediately. The expected binary bytes,
  status, signal, pipe EOF, quota and cleanup outcomes still decide whether the control passes. The intentional
  one-second automatic deadline remains a separate control.

  ```text
  native acquisition -> actual command facts -> physical record -> behavioral verdict -> owned retirement
                                    \________________ failure retains facts and original reasons __/
  ```

  A common test scope records each settled observation before a later assertion or cleanup can fail. Diagnostics
  preserve the exact original reason, including `undefined` or `null`, and independent cleanup failures. No status is
  invented for an acquisition that did not produce an observation. The physical binary records are temporary fixtures;
  structured failure diagnostics are not a claim that every raw fault stream is durably archived.

  This is a test admission and diagnostic repair. It establishes neither a latency target nor a performance gain for the
  published library. Native capture's production deadline policy and validation rules retain their existing contracts.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Cancel record planning
  before replacing persisted data

  Record adapters now capture each operation's settings once and check cancellation after successful metadata/body
  acquisition, before fresh mutation or result publication. Previously an append waiting for `get()` could continue into
  `set()` after the caller aborted. The same ownership rule covers replace planning, directory creation, stat, native
  materialized reads and stream acquisition across record backends.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createLocalStorageAdapter } from "@okikio/opfs/adapter/localstorage";

  const fs = createFileSystem(createLocalStorageAdapter(localStorage, { prefix: "drafts" }));
  const controller = new AbortController();
  try {
    await fs.writeFile("/draft.txt", "first");
    await fs.writeFile("/draft.txt", " next", { mode: "append", signal: controller.signal });
  } finally {
    await fs.close();
  }
  ```

  Cancellation stops admission of new effects; it cannot roll back a mutation already dispatched to a store. Its actual
  acknowledgement or rejection remains authoritative. An append/update implemented by separate record get/set operations
  still requires cooperating writers; a backend-native transactional mode has its own stronger contract. Use the public
  filesystem's `writeFile` with its append mode when constructing lower-level operations directly.

  An acquired native read stream that cannot be published because cancellation arrived is cancelled exactly once before
  refusal completes. The adapter joins the producer's actual cancellation; an independent cancellation fault remains
  alongside the primary package `aborted` error. An uncooperative producer can keep that join pending. This does not
  promise prompt physical retirement of arbitrary borrowed store effects.

  Stored records are copied through their admitted schemas, so adapter decisions do not replay mutable getters.
  Directory projection now owns its acquired iterator explicitly: malformed child metadata and an independently failed
  `return()` both remain observable. Actual EOF performs no extra return, including cancellation caused by its done
  getter. A consumer ending listing early still returns the acquired iterator once.

  Finite controls cover delayed metadata for read/stat/append/replace/mkdir, raw undefined/null/Error cancellation
  causes, preabort without option or storage effects, changing settings, actual store rejection, already-dispatched
  acknowledgement, late acquired stream retirement and independent cleanup failure. These are behavior controls, not
  timing benchmarks or browser durability claims.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Retain native retirement
  failures and stop using consumed stage names

  A failed host write used to lose its original reason when the file descriptor also failed to close. Other paths did
  the opposite: source cancellation, OPFS staged abort and private-copy cleanup failures disappeared. Native writes now
  retain the operation failure and every independently observed retirement failure. A sole reason keeps its exact
  identity; multiple reasons remain in an `AggregateError`, including separate events that throw the same value. Reader
  EOF and stored producer errors release the lock without manufacturing a second failure by cancelling an
  already-terminal stream.

  For host copy, successful rename consumes the private stage name. Cleanup now skips that name instead of possibly
  removing another entry recreated there. Link publication leaves the stage owned, so its removal is awaited and a real
  removal failure rejects the copy. Destination bytes may already be visible when post-publication cleanup fails;
  retrying a copy blindly would not establish what happened. Failed reservation never grants permission to remove a
  collision.

  Browser OPFS positional writes also use the existing resource-local queue. For example, a close admitted after a write
  waits for that write, and a later abort shares the same winning terminal action:

  ```ts
  import { createOpfsDriver } from "@okikio/opfs/driver/opfs";

  const driver = createOpfsDriver(await navigator.storage.getDirectory());
  await driver.writeFile("/state.bin", new Uint8Array([0]), { mode: "replace" });
  const file = await driver.openWritableFile!("/state.bin", { maxPendingBytes: 1024 });
  const written = file.write(new Uint8Array([1, 2]), { at: 0 });
  const closed = file.close();
  console.log(file.abort("late cancellation") === closed); // true: close already won
  await Promise.all([written, closed]);
  ```

  The queue bounds accepted work on this file, not application publication across files. Ordinary operations after
  terminal admission reject. A failed terminal action remains failed for repeated calls; queue settlement does not claim
  successful native cleanup. Existing Node and Deno queues keep the same contract.

  All native stream writers reject non-byte JavaScript chunks rather than silently omitting them. Genuine byte-array
  views remain accepted. OPFS can abort its staged image before commit, whereas host replacement may already have
  truncated its file before invalid input arrives. Neither path gains a provider-universal rollback or durability
  guarantee.

  Authored controls use actual host stages and descriptors with injected independent faults, exact outside-entry bytes,
  source lock state and held OPFS write/terminal actions. Structural OPFS controls prove the driver's ownership
  contract; real browser behavior is a separate gate. No performance or fresh runtime result is inferred from these
  source changes.

  Deno finite-range cancellation also waits for an admitted read after closing the descriptor. This prevents late
  controller writes and early cleanup certification. A real close-induced read rejection remains retirement evidence,
  rather than being filtered by an error name. Held-read controls distinguish descriptor close from read settlement and
  preserve two independent failures even when their reasons are the same object.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Record-backed filesystems
  now refuse malformed SQL integer metadata and stored records whose reported path differs from its physical Cache or
  Web Storage key. This protects directory consumers from seeing a child that cannot subsequently be opened at the path
  listing returned.

  For example, a Cache entry for `/a` containing a valid record that says `/b` previously appeared as `/b` in its parent
  listing. Exact reads still used physical keys, so `/a` failed validation and `/b` was absent. The driver now rejects
  that listing with `TypeError`; the facade retains it as the cause of `FileSystemError`. The read does not move,
  overwrite or repair the corrupt entry. Unrelated keys outside the reserved namespace remain outside this projection.

  ```ts
  import { createFileSystem } from "@okikio/opfs";
  import { createLocalStorageAdapter } from "@okikio/opfs/adapter/localstorage";

  const fs = createFileSystem(createLocalStorageAdapter(localStorage, { prefix: "reports" }));
  try {
    await fs.writeFile("/daily.txt", "accepted result");
    for await (const child of fs.readDir("/")) console.log(child.name);
  } finally {
    await fs.close(); // the injected storage area remains caller-owned
  }
  ```

  Keep the configured namespace exclusive to this record format. When older or externally edited persistence is corrupt,
  inspect and explicitly repair or migrate the original records; a listing failure is not permission to recursively
  clear unrelated application data.

  SQL connectors can return BIGINT metadata as decimal strings. The db0/SQLite record layer previously parsed a numeric
  prefix: `"3junk"` or `"3.5"` became `3`, and a matching three-byte payload could be accepted. It now requires a
  complete nonnegative decimal integer string and a JavaScript safe-integer result. Leading decimal zeros remain
  accepted; signs, whitespace, fractions, exponents, nondecimal notation, trailing text and overflow reject. Genuine
  number and bigint metadata retain the same safe-integer boundary. Canonical base64 and its exact decoded size remain
  independently validated.

  The maintained controls exercise the public driver and facade with independently authored bytes and paths. Native Node
  SQLite tests retain string metadata in caller-owned TEXT columns so SQLite affinity cannot erase the malformed lexeme
  before admission. Browser controls mutate real Cache Storage and localStorage JSON at an unchanged key, prove get/list
  refusal and absence of the ghost path, then exercise explicit repair. These controls do not certify PostgreSQL/MySQL
  connector compatibility, browser crash durability, or every storage engine behind an ecosystem wrapper. No performance
  improvement is claimed; key comparison adds constant work per listed record and complete integer admission scans the
  connector's supplied decimal text.

  Writes bind admitted size/timestamp integers as canonical decimal text. This matters for caller-owned TEXT columns:
  native SQLite can otherwise store a JavaScript number `0` as the text `"0.0"`, which the complete integer reader
  correctly refuses. INTEGER/BIGINT columns apply their ordinary SQL affinity to the same exact decimal parameter. Write
  admission keeps the safe-integer boundary; connector transport cannot silently introduce a fractional spelling into
  the persisted format.

  The exported db0 backend also admits one complete record image before its asynchronous path hash. Changing the
  caller-owned record while hashing is pending cannot mix an original path identifier with later payload or metadata.
  This copy does not transfer ownership of the input record or database.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Finish each mounted
  cancellation scenario before reusing its filesystem

  The Mountpoint and BlobFuse correctness run stalls a real producer, aborts its write, then writes and reads
  `[1, 2, 3]` at the same path. That final byte comparison proves the path can be used again; a timeout alone cannot
  prove that a reader, file, or path lock was released.

  Previously an admission or cancellation deadline could make the case fail while its write was still running. The
  harness recorded the failed case and moved on; only the later filesystem close owned that outstanding operation. Each
  case now owns its producer, both operational alarms, and the pending write together. On every exit it aborts and
  awaits the write before another case can run. An alarm refuses the scenario and never supplies normal EOF. Both
  admission and cancellation have a 60-second operational budget rather than a five-second admission or 1.5-second speed
  assertion.

  ```text
  producer admitted → caller abort → write settles → source unlocked/cancelled once → same-path exact bytes
         ↓ operational refusal
  abort → await actual write settlement → retain original refusal and independent retirement failures
  ```

  The import-safe scenario owner also runs against the memory facade in the maintained runtime controls. Manually held
  alarms and cleanup gates check that timeout, early failure, and alarm-acquisition failure cannot return before the
  owned write settles. The controls retain `undefined`, `null`, and Error rejection identity and an independent late
  failure. A write that reports settlement while retaining its source reader is an independent failure. These controls
  exercise ownership rather than simulate Docker or claim mounted-provider success.

  The five concurrent create/read checks also await every started sibling before the next case. All independent failures
  remain in the failed row through the existing bounded diagnostic serializer, including `undefined`, `null`, and
  aggregated retirement causes. This does not change the authored create/read bytes or benchmark callbacks.

  Run the actual mount workflow with `mise run test:clients`. Its existing mount capability exclusions and byte
  workloads remain unchanged. A backend that ignores cancellation forever still needs the outer runner to terminate it;
  the harness does not report invented cleanup. Historical mounted passes and earlier failed preparations remain
  separate evidence from this revised source.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) Persistent browser fixtures
  now separate native acquisition and retirement from the ordinary test-body budget. Keep using `mise run test:browser`;
  assertions, capability oracles, retries and the global suite timeout are unchanged.

  For the five Firefox byte, cancellation, isolation and reopen scenarios, run:

  ```sh
  mise run test:browser --project=firefox tests/browser/opfs.spec.ts --retries=0
  ```

  A retained Firefox trace showed the first functional evaluation starting only about 100ms before the test's shared
  30-second deadline. Browser launch, page creation, navigation and fixture readiness had already consumed that budget;
  the timeout then closed the page. A later test failed during browser acquisition before running library behavior. This
  was not evidence that the round-trip operation itself waited 30 seconds.

  Each persistent context now launches with a native deadline of at most 30 seconds, shortened when its acquired owner
  has less time left. Separate 90-second fixture setup/teardown retains native retirement time. The native acquisition
  settles through Playwright's cancellation mechanism; the fixture does not leave a `Promise.race()` loser running after
  it times out. Context close is registered immediately and returns one settling promise; profile removal follows
  context release in reverse ownership order.

  ```mermaid
  flowchart LR
    profile[Acquire disposable profile] --> launch[Launch within remaining owner budget]
    launch --> own[Register context release]
    own --> behavior[Run behavioral assertions]
    behavior --> close[Await native context close]
    close --> remove[Remove owned profile]
  ```

  The same-profile reopen case retains its authored write, native close, reopen and independently observed read. Its
  explicit 180-second scenario budget accounts for two acquisitions and closes. Its 30-second scenario reserve plus the
  acquisition owner's additional 30-second retirement reserve leave at least 60 seconds before the scenario deadline at
  acquisition dispatch. The second launch checks that remaining lifetime before dispatch. It still caps each native
  launch at 30 seconds. Profiles now use the same disposable owner rather than leaving cache/profile trees in report
  output. These are finite operational budgets, not new performance claims or a guarantee that an unresponsive OS call
  can be interrupted. Actual supported browser failures remain gate failures.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Preserve the task result
  when Git refuses its checkout

  A completed Linux task could disappear from the preparation journal when a later Git request failed. Its captured
  stderr was also discarded, leaving a generic source-enumeration error after the owned snapshot had already been
  removed. That made a task failure, an ownership refusal, and a missing Git repository difficult to distinguish.

  Preparation now records the actual task code/signal separately from source-hash and revision admission. Both post-task
  requests retain their own failures, and a zero exit does not certify unknown source identity. Exact failed Git
  stdout/stderr bytes, arguments and checkout paths survive in structured journal diagnostics. Cleanup faults remain
  separate; no ownership exception or weaker source scan replaces the failed Git request.

  Use the existing command from the checkout root:

  ```sh
  mise run release -- --operation version
  ```

  Successful preparation keeps the existing candidate and archive workflow. A failed initial admission writes
  `.tmp/releases/authority-<attempt>.json`; a failed snapshot keeps its `gates-<revision>-<attempt>.json` record with
  execution and integrity outcomes. Inspect that evidence before repairing the owning runner. Version2 journals require
  both successful task execution and verified source identity; older successful receipts retain their existing checks. A
  supervisor interruption may leave pending or partial evidence, which cannot become publication authority.

  ### Admit native Git ceilings without selecting another repository

  A damaged snapshot must not borrow an intact ancestor repository. Git commands keep ordinary repository discovery and
  its ownership checks, but set `GIT_CEILING_DIRECTORIES` to the canonical parent of the requested checkout. An invalid
  or missing local Git repository then fails instead of selecting an original checkout above it. The authority boundary
  rejects ambient `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_INDEX_FILE`, `GIT_OBJECT_DIRECTORY`,
  `GIT_ALTERNATE_OBJECT_DIRECTORIES` and `GIT_NAMESPACE` selection overrides. The journal records only the rejected
  variable name in `selection.variable`, not its value.

  A parent path must fit one native ceiling entry. Unix uses `:` as the list separator and rejects a parent containing a
  colon. Git for Windows uses `;`, so a drive-letter path such as `C:\releases` remains one entry, while a parent
  containing a semicolon rejects. The pure ceiling admission applies to Git requests on either platform; it does not add
  Unix permission requirements to Windows plan or upload commands. Preparation itself still requires the documented
  ordinary Unix account. This follows
  [Git's discovery contract](https://git-scm.com/docs/git#Documentation/git.txt-codeGITCEILINGDIRECTORIEScode), its
  [native separator parsing](https://github.com/git/git/blob/v2.51.2/setup.c#L1368-L1374) and
  [Windows separator definition](https://github.com/git/git/blob/v2.51.2/compat/mingw.h#L36). No explicit `--git-dir`
  selection or ownership exception replaces discovery admission.

  ### Retain failed report bytes before retiring their owner

  Snapshot `.tmp/reports` are copied once into the attempt's outer reports directory before cleanup on both success and
  failure. A failed gate does not need a successful fresh Git identity request to retain binary captures and JSON
  reports. The journal marks them `outcome:failed` and `sourceIdentity:expected`: source/revision name the admitted
  attempt inputs, not a newly verified failed snapshot. A copy that fails keeps `copyState:partial` and its independent
  diagnostic while cleanup continues. Only completely successful preparation labels retained reports with verified
  source identity.

  The acquired temporary root and cloned source root must retain their physical identities before any snapshot Git
  request, source read, task dispatch, package copy or report read. Replaced owners produce `SnapshotError` with
  `snapshot.stage:admission`; this is an admission failure, not an invented Git exit. Both post-task integrity attempts
  record their own refusal after the actual task result has been observed. Source files and copied package paths also
  reject nested aliases before reading. Canonical OS prefix aliases such as `/var` and `/private/var` are resolved at
  acquisition; a later gate-created alias does not acquire the outside tree.

  The report root and its `.tmp` parent must be physical directories under that admitted source root. A regular file or
  an outside parent/root alias rejects before capture. Child report aliases retain the existing confined copy rule.
  Serialized failures use `ReportError` with `report.stage:admission` for owner/root admission, or `report.stage:copy`
  for capture after admission. The original cause is retained separately. Consumers can inspect these stable fields
  without matching human diagnostic wording.

  These illustrative selected fields show why a completed failing task, refused source identity and rejected report root
  remain different observations; they are not an actual run receipt:

  ```json
  {
    "passed": false,
    "steps": [{
      "task": "consumer-check",
      "code": 9,
      "execution": { "state": "exited", "success": false, "signal": null },
      "integrity": { "source": { "state": "failed" }, "revision": { "state": "failed" } }
    }],
    "diagnostics": [{ "name": "ReportError", "report": { "stage": "admission" } }]
  }
  ```

  Actual journals also retain completion times, independent causes, reported Git status/raw bytes when Git was
  dispatched, and cleanup faults. Failed or partial retained reports cannot authorize a prepared receipt or publication.
  Retention is local best-effort evidence, not a promise after supervisor interruption or an indefinitely open
  descendant stream.

  ### Restore only physical objects inside the acquired owner

  Preparation records each protected file/directory's original mode and exact device/inode identity before removing
  write permissions. Positive safe integer identities are required; absent, zero or rounded numeric identities cannot
  distinguish owned objects reliably. Cleanup walks the acquired physical temporary root without following symbolic
  links and restores only identities in that protection record. Renaming a protected subtree inside the owner keeps its
  identity, so its permissions can be restored at the new path. Replacing a frozen path with an outside alias never
  grants permission to change that target's mode or bytes. Immutable copied OPFS inputs follow this same rule.

  An unregistered output directory whose gate removed all permissions remains a real cleanup failure; restoration does
  not silently repair arbitrary task output. Descendant restoration errors and the attempted native removal remain
  independent. A replaced temporary root blocks both report capture and cleanup there; the tool leaves the unadmitted
  location alone and records the refusal. A supervisor must use its own previously acquired namespace to retire any
  safely displaced private root. Child-written path markers are observations, never deletion authority.

  The restoration scan adds metadata work per owned entry, including private caches. Gates must be settled and
  quiescent: [Deno's filesystem API](https://docs.deno.com/api/deno/file-system/) exposes path-based `chmod` and
  `remove`, not an atomic handle-based permission-and-deletion transaction. Checks cannot prevent hostile concurrent
  same-user replacement between admission and a syscall, nor promise cleanup after abrupt process termination. These
  limits do not relax source admission, Git trust checks or successful-receipt requirements.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Own buffered reads
  before publishing their stream

  Value-oriented backends, such as memory and record stores, expose a file as one materialized stream chunk. Previously
  `openReadStream()` returned while an internal asynchronous `start()` was still reading the record. A caller abort
  could reach both that pending adapter read and the returned stream wrapper, producing two synthetic aborted failures
  from the same facade request.

  The open promise now owns that materialization before publishing the stream. Opening a missing or malformed buffered
  file rejects the open promise rather than publishing a stream whose first read discovers the acquisition failure.
  After successful opening, one stream owner observes caller cancellation. Native streaming remains incremental and does
  not materialize the body.

  ```ts
  import { createFileSystem, FileSystemError } from "@okikio/opfs";
  import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

  await using fs = createFileSystem(createMemoryAdapter(), { coordination: "local" });
  await fs.writeFile("/state.bin", Uint8Array.of(17, 31), { parents: true });
  const controller = new AbortController();
  const source = await fs.openReadStream("/state.bin", { signal: controller.signal });
  const reader = source.getReader();
  try {
    controller.abort("screen closed");
    await reader.read();
  } catch (reason) {
    if (!(reason instanceof FileSystemError) || reason.code !== "aborted") throw reason;
    console.log(reason.cause); // "screen closed": one cancellation observation
  } finally {
    reader.releaseLock();
  }
  ```

  Cancellation before opening reaches no adapter operation. Cancellation during a buffered read waits for that acquired
  operation to settle, then refuses publication. An actual adapter rejection retains its own cause; checking a later
  signal state does not replace it. When a native stream arrives after cancellation, the facade retires it once and
  joins physical cancellation before rejecting. A failed retirement remains beside the acquisition failure in the
  normalized aggregate cause, including an independently observed equal-valued, null or undefined failure.

  This changes the buffered route's publication boundary, not its memory cost: it still materializes the selected range
  and exposes one chunk, with no added byte copy. Open metrics now count a successful buffered acquisition only after
  that materialization succeeds. Caller options are captured once and cancellation is checked before the next option or
  adapter effect. Existing optimization switches continue to select native versus materialized routes.

  An arbitrary backend that does not settle cannot be preempted by an AbortSignal. Opening and retirement may therefore
  remain pending while the borrowed backend owns physical work. This change does not claim provider atomicity, a memory
  ceiling, or a new cleanup-observer API.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep workload support in
  benchmark input receipts

  A benchmark program could keep the same hash while its shared cancellation barrier, browser cleanup or upstream
  provenance changed. The native collector's old selected roots omitted those inputs, and browser collection had no
  before/after source guard. Dependency installs and generated outputs inside admitted trees could also enter a receipt.

  Native, provider, browser and FUSE collectors now use one maintained support catalog. It includes production and
  benchmark programs, test support, raw upstream provenance, manifests and command wrappers. Correctness test
  definitions and nested dependency/output/VCS trees are excluded; benchmark Playwright specifications remain measured
  programs. Required roots must be regular owned paths, and symbolic links are never followed. Keep executable local
  workload support in these maintained roots rather than linking it from an excluded or external tree.

  Use the canonical collectors from the repository root:

  ```sh
  node bench/report.ts
  OPFS_PROVIDER_VERIFY=1 mise run bench:providers
  mise run bench:browser
  mise run test:clients
  ```

  The native and FUSE reports retain their existing metadata and raw output. Browser collection adds
  `.tmp/reports/browser-bench/inputs.json`; provider orchestration adds `provider-inputs.json` in its report directory.

  Native, FUSE and standalone provider invocations now acquire fresh report directories atomically. The readable
  timestamp is followed by an owned random suffix. Two invocations starting in the same millisecond therefore keep
  separate progress and raw evidence instead of overwriting one another's metadata. Provider children still write into
  their explicitly supplied parent report directory. Receipts retain running or invalid admission separately from
  workload results. An unchanged input receipt does not mean tests passed or timings are valid. A missing required input
  or changed source rejects collection, with failure evidence retained beside raw workload output.

  This catalog deliberately includes some support that a particular workload does not execute; it is not a parsed
  complete import graph. Before/after hashes cannot detect a temporary edit restored between observations or prove
  installed dependency bytes. Use a frozen owned source snapshot and retain runtime/provider identities for comparisons.
  No latency, allocation or throughput change is claimed.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Keep raw request-buffer
  signing and transmission on the same native bytes

  A low-level `request()` can receive an `ArrayBuffer` from another JavaScript realm. Native Fetch can read those bytes,
  but the client previously used a local `instanceof ArrayBuffer` check when deciding how to hash an S3 body or derive
  Azure's Shared Key content length. A foreign three-byte body could therefore use `UNSIGNED-PAYLOAD` in S3 or omit the
  known length in Azure, while Fetch still transmitted all three bytes.

  Raw buffers now use native brand, size and readability checks before credentials or dispatch. Own metadata cannot
  change that range. Detached buffers reject rather than become empty bodies, and genuine empty buffers remain valid.
  Fixed ordinary buffers retain identity without a byte copy only when they have this realm's captured native prototype
  and no own metadata. Hosts can read ordinary backing properties, including `byteLength` and `detached`, during
  BodyInit extraction. Resizable, foreign, custom-prototype or own-metadata backing therefore receives one clean fixed
  copy before hashing, signing and retries. Byte views use the same backing policy with a copy of only their admitted
  native range. Each attempt keeps that captured body even when the original input changes; caller getters are not
  consulted.

  This function accepts an already configured, caller-owned S3 client:

  ```ts
  import type { S3ClientType } from "@okikio/opfs/s3";

  export async function writeRaw(client: S3ClientType): Promise<number> {
    const body = new ArrayBuffer(3, { maxByteLength: 6 });
    new Uint8Array(body).set([1, 2, 3]);
    const writing = client.request({ method: "PUT", key: "raw.bin", body });
    body.resize(0);
    const response = await writing;
    try {
      return response.status;
    } finally {
      await response.body?.cancel();
    }
  }
  ```

  The request keeps the initial three bytes because this resizable input is captured before the asynchronous signing and
  transport steps. A clean local fixed buffer remains borrowed, so its caller still keeps bytes valid and unchanged
  until the request settles, without adding backing properties or changing its prototype. A required raw-buffer copy
  costs the native body length; it is not a performance speedup. Existing S3 raw-buffer hashing costs remain unchanged
  for fixed inputs. Copying still requires caller cooperation during admission.

  ```text
  native raw range → clean local fixed backing without own keys: borrow identity
                   → other genuine backing: copy once → hash/length → sign → repeated attempts
  ```

  The maintained controls calibrate clean authored native `Request` bytes, then send actual same-realm and foreign-realm
  original buffers through the client. They inspect authorization inputs and consume exact native request bytes,
  including false own metadata, custom prototypes, empty and detached inputs, retries, immediate caller changes and
  credential-time mutation. Raw and view backing with a true or throwing `detached` property must not trigger caller
  getters; clean local fixed backing retains its no-copy path. Browser controls use actual same-origin iframe buffers,
  independently compare S3 hashes and Azure lengths, and mutate caller RAB storage at dispatch to test the fixed wire
  snapshot. These are transport/signing controls with synthetic credentials, not evidence that a live cloud provider
  accepted a request. Raw `SharedArrayBuffer` is still outside the declared `BodyInit` contract; shared-backed byte
  views retain their separate fixed wire conversion.

  Browser controls also construct fixed and resizable raw buffers in actual same-origin iframes. They compare the bytes
  consumed by native `Request`, S3 payload hashes from independent Web Crypto, and Azure's prepared `Content-Length`.
  Growing and replacing the caller's resizable bytes at dispatch must leave the admitted fixed wire snapshot intact. An
  actual iframe native resize probe records feature absence. These controls do not claim cloud-network acceptance or
  native `Request` support for bare resizable backing.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) ### Read exact zero-length
  ranges without requesting a byte

  Direct S3 and Azure clients, and their object drivers, now apply the same finite range admission. Previously,
  `length: 0` produced an inclusive one-byte HTTP range. The filesystem adapter already returned no bytes, so
  applications using a client directly saw different behavior.

  ```ts
  import { createS3Client } from "@okikio/opfs/s3";

  const client = createS3Client({
    endpoint: "https://s3.us-east-1.amazonaws.com",
    bucket: "example-bucket",
    region: "us-east-1",
    credentials: { accessKeyId: "replace-with-your-access-key", secretAccessKey: "replace-with-your-secret-key" },
  });
  const empty = await client.get("report.json", { at: 100, length: 0 });
  console.log((await new Response(empty).arrayBuffer()).byteLength); // 0
  const first = await client.get("report.json", { length: 1 }); // requests bytes=0-0
  ```

  A zero-length read returns a local empty stream before credential refresh, authorization or Fetch. It does not check
  whether the object exists. Offsets and lengths must be nonnegative safe integers, and the inclusive end must remain a
  safe integer. Invalid ranges reject before dispatch; rounding and clamping cannot repair them. A captured pre-aborted
  signal also rejects, preserving its observable reason, including null or undefined.

  Nonzero reads retain provider HTTP errors and EOF behavior. In particular, a range starting at or beyond EOF can still
  fail with the provider's range status; the direct protocol client does not promise filesystem slice semantics. Caller
  settings are captured once before authorization. The stream returned for a remote read remains the caller's
  responsibility to consume or cancel.

  Maintained controls use real loopback Fetch through both clients and drivers to inspect headers, returned bytes,
  refusal and absent credential/transport effects. These controls establish the client boundary; real provider
  interoperability remains a separate gate.
- [ef2728f](https://github.com/okikio/opfs/commit/ef2728f17746f9a06b487119b30b109e93325403) The offline Linux Deno lanes
  now disable Deno's optional native `node` launcher while keeping the complete copied cache sealed. Run the same
  maintainer command:

  ```sh
  mise run test:linux
  ```

  Deno 2.9.7 can create a cached `node` alias to its executable in the container image before application code starts.
  That executable lies outside the admitted input tree. Source admission correctly rejected the new alias instead of
  accepting an unguarded runtime dependency. The two Deno containers now use the supported `DENO_DISABLE_NODE_SHIM=1`
  environment setting during root admission, ordinary worker startup and Deno test execution.

  This policy belongs to the offline maintainer lanes. It does not change application environments or library behavior.
  The selected portable, upstream, Deno filesystem and Deno KV tests use Deno directly; their maintained test closure
  does not require a child named `node`. The independent Node 22 and Node 24 lanes still use real Node. Deno's `node:`
  built-in compatibility remains available. If a future Deno fixture launches a runtime child, use the explicit native
  Deno executable, such as `Deno.execPath()`, or admit a separate Node emulation fixture rather than relying on an
  implicit external alias.

  Disabling the launcher alone did not prevent root startup from adding analysis databases and SQLite journal files to
  the copied cache before read-only admission. Root admission now gets a separate UUID-named output cache under `/tmp`.
  That worker uses only local copied modules and native built-ins, so it needs no downloaded dependencies. The container
  owns these disposable runtime outputs, and its receipt declares their path. Ordinary Deno worker startup and tests
  still use the complete root-owned read-only input cache. Inputs are never pruned or made writable to admit startup
  outputs.

  All source, dependency and cache byte, mode, membership and alias guards remain in force. The same complete input
  cache must pass before/after admission; input changes still reject the lane. The independently observed root and
  ordinary worker identities retain their native Deno authority. Later workload subprocess credentials rely on exec
  inheritance and NoNewPrivs rather than a separate proc observation of every descendant. This change makes no
  performance claim and does not certify an arbitrary Deno cache or future runtime version. Setup and output-cache
  disposal remain separate from measured library work.

## 0.1.1 — 2026-12-16

### Patch changes

- Keep npm and JSR on the same OPFS source revision. The release includes the reviewed S3 continuation and response
  handling fixes.

## 0.1.0

2026-10-06

### Preserve Drizzle column types without importing unrelated dialect declarations

The Drizzle driver now exposes a small column contract that retains the table builder's inferred string and number
values. Importing the driver no longer requires consumers to type-check every SQL dialect reached by Drizzle's public
column declarations. Applications still supply actual Drizzle columns; construction rejects missing columns and plain
objects that imitate the column shape before querying the database.

For example, a text path column and a numeric size column remain valid, while a text size column fails the public type
contract. Existing Drizzle tables retain their inference. This change addresses the OPFS declaration boundary;
applications that directly import other Drizzle entry points still depend on those upstream declarations and their peer
requirements.

### Use the configured Blob operation version for SAS requests

Azure SAS requests now select the client's configured REST version through `api-version`, including source URLs for
server-side copy. Previously, Azure could use the token's older signing version to execute an operation even though the
client planned its upload against newer block limits.

The token's signed `sv`, signature and permissions remain intact. The configured client version takes precedence over an
`api-version` embedded in the token or a low-level request query, matching the existing `x-ms-version` header rule.
Applications that need older Blob operation semantics should set the client `version` option explicitly.

### Preserve a multipart source failure after admitted work finishes

A multipart upload can have two independent failures: the input iterator can reject while an already admitted part
upload also fails. The upload now waits for admitted work to settle and preserves both failures. An iterator rejection
is retained even when its rejection value is `undefined`.

This matters when a network-backed input stops midway through an S3 or Azure transfer. Previously, a pooling primitive
could lose the source rejection while draining its remaining operations, leaving the caller without the failure that
interrupted the input.

| Failure                                   | Observable result                                 |
| ----------------------------------------- | ------------------------------------------------- |
| Input fails; admitted operations succeed  | Input rejection is preserved                      |
| An operation fails; input succeeds        | Operation rejection is preserved                  |
| Input and an operation fail independently | Both reasons are retained in an aggregate failure |

Applications should await the transfer's terminal result. A progress notification reports activity; it does not prove
the upload completed. This repair does not add a public pooling API or change caller ownership of provider clients.

### Inspect a storage route before transferring data

OPFS now separates the backend driver, OPFS adapter, and portable filesystem facade. Applications can use native backend
capabilities where they are available and use explicit portable fallbacks elsewhere. Each driver describes its
requirements and limits, so a large upload does not have to discover an unsupported route after reading the input.

```ts
import { createFileSystem } from "@okikio/opfs";
import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";

await using files = createFileSystem(createMemoryAdapter(), { coordination: "local" });
await files.writeFile("/state/config.json", '{"enabled":true}', { parents: true });
const bytes = await files.readFile("/state/config.json");
console.log(new TextDecoder().decode(bytes)); // {"enabled":true}
```

For persistent storage, select a browser OPFS, Node, Deno, Bun, database, S3, or Azure adapter explicitly. Memory
storage lasts only as long as the supplied adapter. Applications retain ownership of injected clients, databases, and
externally opened storage resources.

```text
backend client -> driver -> adapter -> filesystem -> ecosystem bridge
                  native     OPFS       paths, locks      consumer API
                  limits     primitives cancellation
```

This layering matters for object stores: a directory is a key prefix, and append, rename, range reads, and multipart
uploads have backend-specific costs. S3 and Azure Blob clients implement the documented operation subsets; this release
does not claim complete vendor API coverage, a Google Cloud Storage client, or POSIX semantics for every backend.

**Migration:** code using backend-specific internals should select a public driver or adapter subpath. Importing the
root does not connect to providers or initialize a browser worker. Host roots are lexical mappings and can follow
existing symlinks; they are not a filesystem security sandbox.
