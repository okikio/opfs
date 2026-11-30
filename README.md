# @okikio/opfs

Read and write files through one TypeScript API, with storage supplied by browser OPFS, a host filesystem, an object
store, or a database. OPFS means Origin Private File System, the browser storage API that this package uses as its
file-and-directory model.

Each backend retains its own limits and guarantees. Before a write, use `inspect()` to see available capabilities and
`plan()` to check known constraints. These operations help the application choose a supported route; they do not make
every backend behave like a local disk.

## Follow a file operation

Application code normally calls `FileSystem`, the filesystem returned by `openFileSystem()` or `createFileSystem()`. It
owns virtual paths, handles, cancellation, and the available fallbacks. The lower layers translate that request into the
selected backend's operations:

![The layers of @okikio/opfs: your code, an optional bridge, FileSystem, an adapter in one of three shapes (object, file, record), a driver, a client and the backend, with one S3 write traced through each layer](docs/assets/layers.svg)

The orange path follows one `fs.writeFile()` to S3. The dashed line is `fs.backend`: the typed client behind the driver,
for calls a file API cannot express, such as deleting one B2 version.

| Component           | Responsibility                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Client, when needed | Implements a wire protocol, such as S3 or Azure Blob REST.                                                               |
| Driver              | Implements backend operations and reports limits, requirements, optimizations, physical metrics, and resource ownership. |
| Adapter             | Translates the driver into the OPFS primitives required by `FileSystem`.                                                 |
| `FileSystem`        | Provides the application's file API, including paths, handles, coordination, failure mapping, and planning.              |
| Optional bridge     | Lets another ecosystem use an existing `FileSystem`, for example through an unstorage driver.                            |

A filesystem call travels through the adapter to the driver and, when needed, the protocol client. A bridge is a
separate consumer of the filesystem. Node, Deno, Bun, browser OPFS, IndexedDB, and SQLite do not need a separate
protocol client.

Start with [choosing a storage layer](docs/model.md) for a complete save/read example, an executable key-value bridge
example, and diagrams that explain why an adapter brings storage in while a bridge exposes a filesystem outward.

## Start with the storage you own

Browser OPFS has a root convenience function:

```ts
import { openFileSystem } from "@okikio/opfs";

await using fileSystem = await openFileSystem();
await fileSystem.writeFile("/state/app.json", "{}", { parents: true });
```

Server code can compose each layer explicitly:

```ts
import { createFileSystem } from "@okikio/opfs";
import { createNodeAdapter } from "@okikio/opfs/adapter/node";

await using fileSystem = createFileSystem(
  createNodeAdapter({ root: "./data" }),
  { coordination: "local" },
);
```

`createNodeAdapter()` is a convenience composition. The explicit form is useful when an application wants to inspect or
use the backend driver before it creates a filesystem:

```ts
import { createFileSystem } from "@okikio/opfs";
import { createFileAdapter } from "@okikio/opfs/adapter/file";
import { createNodeDriver } from "@okikio/opfs/driver/node";

const driver = createNodeDriver({ root: "./data" });
console.log(driver.inspect());
console.log(driver.plan({ operation: "write", path: "/large.bin", size: 1_000_000 }));

const adapter = createFileAdapter(driver);
await using fileSystem = createFileSystem(adapter);
```

The root entrypoint remains import-safe in Window, Worker, Deno, Bun, and Node contexts. Runtime-specific code stays on
explicit subpaths. Importing the root package does not connect to a provider, read credentials, start workers, or
configure application logging.

For host filesystem drivers, `root` is a lexical virtual-path mapping rather than a security sandbox. Node, Deno, and
Bun native file operations can follow symbolic links already present below that directory. Use a trusted host root when
an independent process or untrusted user can mutate the host filesystem.

## Layer inventory

The first-party integration set is broad, but each layer has one job.

| Family          | Client                | Driver                 | Adapter                 | Reverse bridge                          |
| --------------- | --------------------- | ---------------------- | ----------------------- | --------------------------------------- |
| browser OPFS    | n/a                   | `driver/opfs`          | `adapter/opfs`          | filesystem itself                       |
| Node filesystem | n/a                   | `driver/node`          | `adapter/node`          | ecosystem-specific                      |
| Deno filesystem | n/a                   | `driver/deno`          | `adapter/deno`          | ecosystem-specific                      |
| Bun filesystem  | n/a                   | `driver/bun`           | `adapter/bun`           | ecosystem-specific                      |
| memory          | n/a                   | `driver/memory`        | `adapter/memory`        | generic KV bridge possible              |
| Deno KV         | n/a                   | `driver/deno-kv`       | `adapter/deno-kv`       | generic KV bridge possible              |
| localStorage    | n/a                   | `driver/localstorage`  | `adapter/localstorage`  | generic KV bridge possible              |
| extension       | n/a                   | `driver/extension`     | `adapter/extension`     | `watchStorageArea()` change feed        |
| IndexedDB       | n/a                   | `driver/indexeddb`     | `adapter/indexeddb`     | generic KV bridge possible              |
| Cache Storage   | n/a                   | `driver/cache`         | `adapter/cache`         | cache-specific bridge not yet provided  |
| SQLite rows     | engine-owned          | `driver/sqlite`        | `adapter/sqlite`        | see database direction below            |
| db0             | connector-owned       | `driver/db0`           | `adapter/db0`           | no fake SQL projection                  |
| Drizzle         | dialect/driver-owned  | `driver/drizzle`       | `adapter/drizzle`       | no fake SQL projection                  |
| RxDB            | RxStorage-owned       | `driver/rxdb`          | `adapter/rxdb`          | full RxStorage bridge not yet provided  |
| unstorage       | upstream driver-owned | `driver/unstorage`     | `adapter/unstorage`     | `bridge/unstorage`                      |
| S3              | `s3`                  | `driver/s3`            | `adapter/s3`            | object-specific bridge not yet provided |
| Azure Blob      | `azure`               | `driver/azure`         | `adapter/azure`         | object-specific bridge not yet provided |
| GCS             | `gcs`                 | `driver/gcs`           | `adapter/gcs`           | object-specific bridge not yet provided |
| B2              | `b2`                  | `driver/b2`            | `adapter/b2`            | object-specific bridge not yet provided |
| Swift           | `swift`               | `driver/swift`         | `adapter/swift`         | object-specific bridge not yet provided |
| WebDAV          | `webdav`              | `driver/webdav`        | `adapter/webdav`        | file contract                           |
| WebHDFS         | `webhdfs`             | `driver/webhdfs`       | `adapter/webhdfs`       | file contract                           |
| R2 binding      | `r2`                  | `driver/r2`            | `adapter/r2`            | object-specific bridge not yet provided |
| Workers KV      | binding-owned         | `driver/cloudflare-kv` | `adapter/cloudflare-kv` | generic KV bridge possible              |
| D1              | binding-owned         | `driver/d1`            | `adapter/d1`            | generic KV bridge possible              |

`adapter/file`, `adapter/record`, and `adapter/object` are reusable translators for third-party drivers. `driver/file`,
`driver/record`, and `driver/object` are the corresponding backend-native contracts.

## Select a native client or preview

A native client preserves provider IDs, revisions and publication rules. It becomes a filesystem only when a driver and
adapter define that translation. For example, duplicate Drive names do not silently become unique paths. Credentials,
injected services and transport resources remain caller-owned. See the capability guide before choosing retry, overwrite
or cancellation behavior.

| Task                      | Guides and boundaries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloud object access       | [GCS](docs/provider/gcs.md), [B2](docs/provider/b2.md), [Swift](docs/provider/swift.md) and [R2 bindings](docs/provider/bindings.md) expose native conditions and ranges. GCS generations remain distinct from ETags.                                                                                                                                                                                                                                                                                            |
| Record file fields        | [PocketBase](docs/provider/pocketbase.md) preserves collection/record IDs, server-returned names and separate protected-file tokens. File-field updates and whole-record deletion retain different permissions.                                                                                                                                                                                                                                                                                                  |
| Supabase REST files       | [Supabase](docs/provider/supabase.md) separates API credentials, public downloads and signed capabilities. Native RLS deletion omissions remain unresolved; this client is separate from the S3 profile.                                                                                                                                                                                                                                                                                                         |
| Nextcloud uploads         | [Nextcloud](docs/provider/nextcloud.md) writes native chunk sessions with explicit caller-held acknowledgments and final MOVE receipts. Generic file access remains WebDAV; backend offload and verified resume are separate.                                                                                                                                                                                                                                                                                    |
| Seafile                   | [Seafile](docs/provider/seafile.md) separates user-token API requests from scoped data capabilities and preserves native collision names.                                                                                                                                                                                                                                                                                                                                                                        |
| lakeFS                    | [lakeFS](docs/provider/lakefs.md) separates native branch staging from branch-wide commits; caller-owned writer coordination and uncertain publication remain explicit.                                                                                                                                                                                                                                                                                                                                          |
| Restic REST               | [Restic](docs/provider/restic.md) reads and transfers bounded opaque repository objects, with complete SHA-256 verification separate from backup decryption, locks and restore.                                                                                                                                                                                                                                                                                                                                  |
| Scientific images         | [FITS](docs/dataset/fits.md) previews typed image values with separate whole-HDU checksums. [netCDF classic](docs/dataset/netcdf.md) reads selected typed variables across interleaved records; checksum-free data and explicit producer compatibility stay visible. [Zarr v2](docs/dataset/zarr.md) selects uncompressed numeric chunk ranges through a caller-owned snapshot store. [LAS 1.2](docs/dataset/las.md) previews uncompressed point columns with explicit coordinate scaling and opaque extensions. |
| HDF5 previews             | [Classic HDF5](docs/dataset/hdf5.md) lists direct root links and reads selected contiguous standard numeric values; chunking, filters and netCDF-4 interpretation remain separate.                                                                                                                                                                                                                                                                                                                               |
| ArFS                      | [Public ArFS 0.15](docs/content/arfs.md) inspects caller-selected metadata revisions and binds explicit file sources for archive previews; IDs remain assertions.                                                                                                                                                                                                                                                                                                                                                |
| Arweave verification      | [Selected RSA format-2 transactions](docs/content/arweave.md) verify signatures and complete bounded payload roots before returning owned sources; chain inclusion remains unexamined.                                                                                                                                                                                                                                                                                                                           |
| UnixFS                    | [UnixFS](docs/content/unixfs.md) verifies acquired blocks and reconstructs selected file ranges through an injected reader; unselected descendants remain unexamined. Opt-in native Kubo HAMT lookup and bounded complete directory-link listing preserve that distinction.                                                                                                                                                                                                                                      |
| Firebase Storage          | [Firebase](docs/provider/firebase.md) uses explicit Rules authentication and native resumable commands, separate from GCS IAM. Final session status and object metadata publication receipts remain distinct.                                                                                                                                                                                                                                                                                                    |
| HTTP and remote files     | [HTTP](docs/provider/http.md) exposes one revision-bound source. [WebDAV](docs/provider/webdav.md), with a [scoped Infinite Scale profile](docs/provider/ocis.md), and [WebHDFS](docs/provider/webhdfs.md) expose documented file profiles; [FTP/explicit FTPS](docs/provider/ftp.md) and [SFTP v3](docs/provider/sftp.md) require injected transports.                                                                                                                                                          |
| Content repositories      | [CMIS](docs/provider/cmis.md) preserves native document IDs, typed properties, versions and change-token receipts without filesystem projection.                                                                                                                                                                                                                                                                                                                                                                 |
| Native drive IDs          | [Drive](docs/provider/drive.md), [OneDrive](docs/provider/onedrive.md), [Dropbox](docs/provider/dropbox.md), [Box](docs/provider/box.md) and [pCloud](docs/provider/pcloud.md) preserve provider-specific identity/version/session evidence. Signed download capabilities receive no provider authorization.                                                                                                                                                                                                     |
| Native drive paths        | [Yandex Disk](docs/provider/yandex.md) preserves mutable `disk:/` paths, explicit initial-download OAuth grants and asynchronous mutation receipts. It supplies no immutable source or canonical recursive-delete projection.                                                                                                                                                                                                                                                                                    |
| Runtime database bindings | [Workers KV](docs/provider/bindings.md) retains eventual consistency. [D1](docs/provider/d1.md) uses a caller-owned versioned small-file SQL layout with bounded metadata pages.                                                                                                                                                                                                                                                                                                                                 |
| Restartable uploads       | [tus and transfers](docs/transfer/README.md), [S3 multipart](docs/transfer/s3.md) and [Azure block continuation](docs/transfer/azure.md) use explicit checkpoints and reconciliation. Keep sources immutable, save checkpoints atomically and enforce exclusive destination ownership. Azure has no uncommitted-block-only abort operation.                                                                                                                                                                      |
| Content-addressed bytes   | [IPFS/CID/CAR](docs/provider/ipfs.md) separates gateway trust from verified complete raw blocks. [OCI](docs/provider/oci.md) verifies bounded complete manifests/blobs, without merging image layers. [Git](docs/content/git.md) verifies loose objects; [Git LFS](docs/content/lfs.md) separates native transfers from bounded whole-object SHA-256 verification. Neither resolves refs or publishes a repository. None establishes publisher identity.                                                         |

[CouchDB attachments](docs/provider/couchdb.md) expose native document revisions, exact byte streams and explicit
mutation receipts. Applications own document fields, conflict resolution and any filesystem projection.

[etcd](docs/provider/etcd.md) exposes native byte keys, revision conditions and explicit lease choices.
[HTTP upload draft 15](docs/transfer/upload.md) preserves a resumable resource across client restarts while keeping byte
acknowledgements separate from the target application’s final response. Neither supplies filesystem semantics.

For a nested preview, first choose a revision-bound [byte source](docs/source.md), open the matching reader, inspect its
entries and request a finite member interval. A reader may still need a full ciphertext or compressed prefix. Inspect
its plan and returned integrity evidence before displaying or publishing bytes; an early prefix can precede a later
checksum failure. The application owns rendering, extraction policy and recovery.

| Preview task               | Guides and boundaries                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ZIP, TAR and CPIO members  | [ZIP/ZIP64](docs/archive/README.md), including [unencrypted BZip2](docs/archive/zip/bzip.md) and [EOS-required LZMA](docs/archive/zip/lzma.md) members, [TAR](docs/archive/tar.md) and [CPIO newc/CRC](docs/archive/cpio.md) support their documented readers and read-only views. Views refuse ambiguous names and links before member acquisition.                                                                                                                                                                                                                                                       |
| LHA previews               | [LHA](docs/archive/lha.md) indexes header levels 0–2 and reads stored members with separate header and whole-file CRC scopes; names remain inert.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ARJ previews               | [ARJ](docs/archive/arj.md) indexes single-volume headers and previews stored files with mandatory header CRCs and explicit whole-member verification costs.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Memcached values           | [Memcached](docs/provider/memcached.md) preserves opaque cache bytes, native CAS, explicit flags/expiry and uncertain mutation outcomes over a caller-supplied channel.                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| MCAP recordings            | [MCAP](docs/dataset/mcap.md) pages physical messages with exact timestamps and previews opaque payloads or attachments with explicit CRC scopes.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| BinHex attachments         | [BinHex](docs/archive/binhex.md) preserves data and resource forks, with replay costs and separate header, fork and terminal checks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Shapefile geometry         | [Shapefile](docs/dataset/shapefile.md) previews supplied 2D geometry and raw DBF rows without guessing CRS, encoding or sibling files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Pub/Sub messages           | [Pub/Sub](docs/provider/pubsub.md) publishes bytes and explicitly settles deliveries; message acknowledgements are separate from file semantics.                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| GeoTIFF rasters            | [GeoTIFF](docs/dataset/geotiff.md) plans raw uncompressed windows while keeping geospatial declarations and physical tile bytes distinct.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| QCOW2 guest bytes          | [QCOW2](docs/image/qcow2.md) resolves selected standalone disk bytes and zero regions without mounting guest filesystems.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Redis and Valkey values    | [Redis/Valkey](docs/provider/redis.md) preserves binary keys, explicit expiry and native conditional replies over caller-supplied connections.                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Authenticated JWE previews | [JWE](docs/crypto/jwe.md) authenticates whole bounded compact messages before exposing a disposable plaintext source for nested archive previews.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| JetStream messages         | [NATS](docs/provider/nats.md) publishes native byte messages and reads explicit stream sequences through caller-supplied exclusive channels.                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Parquet numeric columns    | [Parquet](docs/dataset/parquet.md) reads selected flat physical numeric rows with separate null masks and page checksum evidence.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Archive creation           | [Streaming TAR/PAX](docs/archive/tar.md) and [STORED ZIP32](docs/archive/zip/write.md) have narrower writer profiles than the readers.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Sequential compression     | [Native streams](docs/codec/native.md) support gzip/zlib/raw DEFLATE and available host Brotli/Zstandard codecs. Independent footer checks apply to gzip/zlib; raw native EOF alone does not prove structural completeness. [LZ4](docs/codec/lz4.md) independently decodes modern frames; full content checksum evidence requires EOF.                                                                                                                                                                                                                                                                     |
| Password-protected content | [Legacy ZipCrypto](docs/archive/zip/password.md) supplies no authentication. [WinZip AES](docs/archive/zip/aes.md) authenticates complete member ciphertext first: STORED decrypts covering blocks, while DEFLATE decrypts all bounded compressed bytes before interval inflation. Names remain unauthenticated. The separate [Tink payload profile](docs/crypto/README.md) authenticates selected segments. [Cryptomator](docs/crypto/cryptomator.md) authenticates selected format-8 content chunks and ordinary names with caller-unlocked keys; original EOF and name/content binding remain separate. |
| Other archive containers   | [CAB](docs/archive/cab.md) reads NONE/MSZIP ranges with explicit history-replay costs; [7z](docs/archive/seven.md) reads single COPY/LZMA1/LZMA2 streams and bounded encoded headers with separate CRC scopes; [ar](docs/archive/ar.md) exposes normal GNU/BSD member sources. [XAR](docs/archive/xar.md) indexes Apple-profile stored/zlib members with separate checksums. Additional codecs remain explicit unsupported profiles.                                                                                                                                                                       |
| XZ compressed streams      | [XZ](docs/archive/xz.md) indexes single-stream LZMA2 blocks and verifies selected complete blocks with CRC32/CRC64. Prefix reads can leave checks pending; checksums do not authenticate content.                                                                                                                                                                                                                                                                                                                                                                                                          |
| BZip2 streams              | [BZip2](docs/codec/bzip.md) verifies complete blocks before streaming their output. Prefix cancellation leaves the combined stream checksum pending; transformed block memory and expanded output have separate limits.                                                                                                                                                                                                                                                                                                                                                                                    |
| Raw LZMA streams           | [LZMA](docs/codec/lzma.md) incrementally decodes explicit Alone/raw LZMA1/raw LZMA2 profiles with finite dictionary, CPU and byte budgets. Raw codec termination supplies no checksum or authentication and does not imply 7z/XZ container support.                                                                                                                                                                                                                                                                                                                                                        |
| RAR5 members               | [RAR5](docs/archive/rar.md) indexes original physical headers and previews STORED members. CRC-present previews verify the whole member by default; deferred ranges leave CRC pending.                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Disk-image members         | [ISO9660/Joliet](docs/archive/iso.md) and [UDF 1.02](docs/archive/udf.md) index their selected image profiles and read exact file extents without mounts. [WIM](docs/archive/wim.md) exposes ordinary stored/32 KiB XPRESS-Huffman/LZX image metadata and selected resources with separate SHA-1 evidence. Rock Ridge, additional UDF layouts and other WIM codecs are separate.                                                                                                                                                                                                                           |
| Captures and messages      | [WARC](docs/archive/warc.md) (plain and `.warc.gz`, read and write), [WACZ](docs/archive/wacz.md) and [ARC](docs/archive/arc.md) expose stored protocol blocks, retaining HTTP headers. [MIME](docs/archive/mime.md) and [MBOX](docs/archive/mbox.md) provide bounded attachment/mailbox previews without rendering or authenticity claims.                                                                                                                                                                                                                                                                |
| Preservation inventories   | [BagIt](docs/archive/bagit.md) separates supplied inventory coverage from selected-file fixity. [OCFL](docs/archive/ocfl.md) resolves explicit version states and distinguishes exact inventory from selected-content verification. Neither implies whole-repository validity.                                                                                                                                                                                                                                                                                                                             |

[Third-party extensions](docs/extensions.md) use public driver/source contracts, read-only adapters, bridges and
explicit codec capabilities without global registration. The [expansion status](docs/development/expansion.md) is the
maintained summary of implemented profiles, proof levels and remaining groups. A container or authored protocol fixture
does not establish live-service IAM, CORS, durability or universal format compatibility.

[Netlify Blobs](docs/provider/netlify.md) has a first-party client for bounded complete objects, metadata observations,
one listing page and conditional writes. The account API negotiates data URLs that the application must approve; account
credentials stay off those data requests. The versioned SDK-wire profile does not supply a filesystem adapter or
resumable upload.

For a retained log rather than files, [Kafka](docs/provider/kafka.md) appends binary records and reads explicit offsets
in one selected partition. The application supplies authenticated exclusive channels and retains acknowledgments or
reconciles unknown append outcomes. It does not create a filesystem projection or manage consumer-group offsets.

## Drivers are independently useful

A driver is not an adapter with a new name. It owns backend mechanics that remain meaningful without `FileSystem`.

A configured driver reports:

```text
name and storage family
stable backend operations/capabilities it provides
backend resource ownership: none / borrowed / owned
requirements and current availability
provider hard limits
implementation safety limits
user-selected policy limits
dynamic limits that still require probing
behavior-changing and transparent optimizations
structured preflight problems and actions
physical metrics when available
owned-resource disposal when applicable
```

Limits always include provenance. For example, Deno KV can report its serialized provider ceiling separately from the
smaller raw payload budget this library chooses to leave room for serialization overhead. A caller can therefore
distinguish a provider rule from an implementation safety choice and from its own `maxParts` policy.

`plan()` is deterministic and performs no provider I/O:

```ts
const plan = driver.plan({
  operation: "write",
  path: "/archive/data.bin",
  size: 80 * 1024,
  source: "bytes",
  mode: "replace",
});

for (const problem of plan.problems) console.log(problem.code, problem.limit);
for (const action of plan.actions) console.log(action.kind);
```

Dynamic facts such as available quota remain unknown until a separate explicit probe supplies them. The planner never
invents a quota or silently performs network/storage I/O.

## Capabilities are layered instead of flattened

`driver.inspect()` describes the backend. `FileSystem.inspect()` adds the adapter translation and effective facade
routes:

```ts
const inspection = fileSystem.inspect();

inspection.driver; // provides, ownership, requirements, limits, optimizations
inspection.adapter; // native OPFS translation capabilities
inspection.support; // effective native/emulated/partitioned/unsupported routes
inspection.optimizations; // facade route switches
inspection.metrics; // logical filesystem counters
inspection.driverMetrics; // physical backend counters when available
```

`FileSystem.plan()` combines the driver preflight with adapter and facade policy. Problems remain structured and retain
the layer that identified them. Human-readable messages are presentation data, not the machine contract.

```ts
const plan = fileSystem.plan({
  operation: "write",
  path: "/video.bin",
  source: "stream",
  size: 512 * 1024 * 1024,
});

if (!plan.supported) {
  // Example actions: partition, change-policy, reduce-input, select-driver.
  console.log(plan.problems, plan.actions);
}
```

Every optimization that can change request count, failure timing, storage layout, consistency, atomicity, or another
observable property is independently disableable and visible through inspection.

## Object storage keeps object semantics

S3 and Azure Blob do not become fake POSIX disks. Their clients keep protocol-specific operations while object drivers
expose portable object mechanics to the adapter.

```text
S3 REST / Azure Blob REST
          |
          v
       client
          |
          v
    object driver
          |
          v
    object adapter
          |
          v
    FileSystem
```

A complete replacement can stream through multipart/block upload. Append and update normally require read-modify-write.
For generic record drivers, backend transaction availability does not make the adapter's separate read and replace steps
atomic across independent owners. Stronger append/update semantics require a native driver mode, provider condition, or
external serialization. Server-side copy remains a separate capability because routing bytes through JavaScript is not
equivalent to a provider control plane copy.

The S3 client exposes two optimization switches that are useful to inspect and benchmark:

- `delayedMultipart`: buffers the first bounded part so a small unknown-length stream can use `PutObject`. Disable it
  when the multipart request lifecycle itself is required.
- `signingKeyCache`: reuses the derived SigV4 signing key for unchanged credentials/date/region/service. It does not
  change the signed request semantics.

Azure exposes `blockUpload` and `serverCopy` independently. Disabling block upload removes native streamed-write support
rather than pretending a stream can still be sent without staging. Disabling server copy makes the object adapter/facade
choose an honest fallback when one can preserve the requested semantics.

See [docs/provider/s3.md](docs/provider/s3.md) and [docs/provider/azure.md](docs/provider/azure.md) for the protocol
contracts.

Streamed uploads preserve the producer's failure or cancellation reason after admitted requests settle. When a provider
request also fails independently, the client reports both reasons in an `AggregateError`, with the producer's reason as
the cause. This lets callers distinguish a failed source from a failed provider without losing either error.

## Deno KV is the reference partitioned record driver

Deno KV demonstrates why one flat `maxFileBytes` number is insufficient. The driver separates:

```text
provider:        serialized key/value and atomic-operation ceilings
implementation: conservative inline/part payload budgets
user policy:     partition mode, part size, max parts, I/O concurrency
derived:         logical file capacity for the selected layout
```

Large files use immutable physical generations, a manifest-last visibility point, and explicit age-gated reclamation:

```text
old manifest -> old parts

write new part 0..N
        |
        v
atomic check old version
        |
        v
CAS publish new generation + retire old generation
                  visibility point
        |
        v
pinned readers keep using immutable old parts
        |
        v
claim after retirement grace and reader release
```

Deno KV v3 checks writer ownership and part identity in each physical transaction. Publication atomically checks the old
logical entry, publishes the new generation and retires its predecessor. Readers acquire bounded renewable pins before
reading parts. Collection requires a versioned ownership claim and zero present pins; age alone never authorizes
removal. A reader paused beyond its default 60-second lease can fail with `locked` and must reopen. The one-hour default
grace starts at retirement; unpublished crash work becomes eligible after writer lease expiry. Per-pass scan/deletion
bounds and continuation cursors keep maintenance explicit. Optional `maxRetainedBytes`/`maxGenerations` reject partition
admission when aggregate retained bodies fill the namespace policy. They exclude inline records and provider overhead.

The convenience adapter keeps its concrete driver: `adapter.driver.collect()`, `adapter.driver.maintenance`, and
`await adapter.driver.probe()` expose maintenance, configured leases and live retention. No background timer starts.
Legacy logical entries require a quiescent export/import to a fresh prefix; there is no automatic destructive migration.
Unknown-length streamed replacement uses the partitioned lane when enabled. `partition: "never"` selects the bounded
inline/facade path. See [storage ownership](docs/storage.md) for the complete state and lifetime contract.

The preflight planner also evaluates the concrete virtual path. Deno KV limits serialized keys, so file size alone is
not enough to decide whether an operation is admissible.

Host drivers accept an explicit root-scoped `profile`; the ordinary native default stays convenient, while known
Mountpoint/BlobFuse modes reject unsupported strong publication before I/O. See [host profiles](docs/provider/host.md)
for complete examples, advanced declarations, and the explicit best-effort alternative.

Existing file destinations survive prepublication copy failures by default. Host copy stages into an exclusively owned
sibling; tree replacement requires explicit `preserve: false`. Positional resources order accepted work, bound pending
buffers and reserve a winning close/abort slot. Reverse bridges use a marked dedicated `/.opfs-kv` area and preserve
exact JS-string keys; clear retains unrelated files. [Storage ownership and publication](docs/storage.md) teaches these
contracts, advanced guarantee controls, recovery, migration and provider/runtime limits.

## Database direction matters

There are two different database architectures and the package documents them separately.

### Database-backed filesystem

The existing SQLite/db0/Drizzle/RxDB drivers store logical filesystem records in an existing database abstraction:

```text
Database / collection
       |
       v
record driver
       |
       v
record adapter
       |
       v
FileSystem
```

For Drizzle, the caller supplies a connected database and a table. The generic driver intentionally reports replacement
as best-effort because its portable CRUD route is delete then insert. A dialect-specific driver can expose stronger
binary, transaction, upsert, or partition behavior without weakening the generic contract.

### Database file stored on OPFS

Using OPFS as storage for a SQLite database is the opposite direction:

```text
application
    |
  Drizzle
    |
SQLite engine
    |
SQLite VFS
    |
FileSystem / native OPFS
```

`adapter/sqlite` does **not** implement this topology. It stores virtual filesystem records inside an already connected
SQLite database. A future SQLite VFS integration must implement the database engine's real VFS contract. It must not be
represented as an SQL bridge that only renames filesystem methods.

See [docs/ecosystems.md](./docs/ecosystems.md) for concrete Drizzle/db0/RxDB behavior.

## Bridges are real reverse contracts

A bridge starts from `FileSystem` and implements an ecosystem contract. Direction metadata lives under `integration/`
and is not itself a bridge.

The package currently provides:

- `bridge/kv`: a small hierarchical key-value contract over any `FileSystem`.
- `bridge/unstorage`: an unstorage Driver-shaped implementation over any `FileSystem`.

The unstorage layout keeps `foo` and `foo:bar` distinct even though a normal filesystem path cannot be both a file and a
directory.

```text
unstorage
    |
bridge/unstorage
    |
FileSystem
    |
any configured adapter/driver stack
```

`integration` definitions state which directions are real. RxDB, db0, and Drizzle currently remain honest one-way
integrations because a filesystem alone is not an RxStorage query/conflict/change-stream engine or a SQL engine.
Third-party packages can use `defineIntegration()` and the driver/adapter primitives without registering global state.

## Testing and benchmarks follow the layers

The [validation guide](docs/development/validation.md) explains the permanent suites, runtime lanes, correctness
oracles, and benchmark comparisons. Local execution logs and investigation reports stay in ignored `.tmp/reports/`
directories.

Deno is the primary runtime and release authority. Portable behavior uses `node:test` with `@std/expect` because Deno
can run those contracts directly. Node and Bun run the same portable tests as compatibility lanes, plus their
runtime-specific filesystem tests. Their ambient type extensions must not redefine the Deno-checked public core.
Playwright Test owns actual Window, Worker, iframe, ServiceWorker, persistence, and browser-storage coverage.
Testcontainers owns disposable SeaweedFS and Azurite provider fixtures.

Provider benchmarks compare:

```text
official/native baseline
        |
project protocol client
        |
project driver
        |
project adapter
        |
facade metrics:none
        |
facade metrics:basic
```

`bench/provider/mount.bench.ts` adds the same staircase above already-mounted AWS Mountpoint and Azure BlobFuse
filesystems. Set `OPFS_MOUNTPOINT_S3_ROOT` and/or `OPFS_BLOBFUSE_ROOT` before `OPFS_FUSE_BENCH=1 mise run test:clients`.
The benchmark uses only file operations that can be compared through the mounted filesystem contract. It does not count
an unsupported filesystem operation as a performance failure.

Mise tasks are the repository command authority:

```sh
mise run prepare:deps
mise run check
mise run test
mise run prepare:browser && mise run test:browser
mise run test:providers
mise run bench:local
mise run bench:providers
mise run prepare:browser && mise run bench:browser
OPFS_FUSE_BENCH=1 mise run test:clients   # requires external mounts
```

Mise tasks in `.mise/tasks/` own checks, runtime suites, package builds and benchmarks, and `mise.toml` pins the
runtimes and tools they use. GitHub Actions owns triggers, permissions, matrices, outputs and secrets, then calls those
same tasks. See [repository tooling](docs/development/tooling.md).

## Read next

- [Choose a storage layer](./docs/model.md) builds the client/driver/adapter/filesystem/bridge mental model with
  complete examples and operation diagrams.
- [Public API](./docs/api.md) explains filesystem, inspection, planning, driver, adapter, and bridge entrypoints.
- [Architecture](./docs/design.md) explains layer ownership, invariants, partitioning, metrics, and lifecycle.
- [Adapters and drivers](./docs/adapters.md) explains the first-party translation/backend matrix and extension
  contracts.
- [Ecosystems](./docs/ecosystems.md) explains unstorage, RxDB, db0, Drizzle, SQLite direction, and reverse bridge
  constraints.
- [Environments](./docs/environments.md) explains browser realms, Deno, Bun, Node, and server coordination.
- [Providers](docs/development/providers.md) explains Testcontainers and provider/filesystem baseline benchmarks.
- [Validation](docs/development/validation.md) defines the release gates and this repository's test matrix.
- [Sources](docs/development/research.md) records the standards and upstream contracts used by the implementation.
- [Releasing](docs/development/releasing.md) explains release and registry publication.

## Releases

Use the [Sampo release workflow](docs/development/releasing.md) to author explanatory release notes, synchronize package
versions, inspect exact artifacts, and publish with independent JSR/npm receipts and fresh public-consumer checks.

[age](docs/crypto/age.md) authenticates selected covering payload chunks under a caller-unlocked file key, so an
application can inspect a nested archive without collecting all plaintext. Whole-file verification remains explicit.
[ORC](docs/dataset/orc.md) reads selected uncompressed physical numeric columns with separate validity masks and no
invented integrity guarantee. [AMQP](docs/provider/amqp.md) retains native publication confirmations and explicit
destructive queue reads; applications own topology and recovery after uncertain mutations. Each module is optional and
has its own limits and ownership contract.

[BAM](docs/dataset/bam.md) adds a bounded sequential alignment preview over checked BGZF blocks, with a separate preview
count and lifetime safety limits. Records may cross blocks; returned pages distinguish deliberate stops from observed
EOF. The first profile requires a canonical physical final marker and supports ordered scalar auxiliary values. Focused
candidate tests passed on Deno, Node and Bun; installed-package and CI gates remain pending. Regional BAI/CSI queries,
CRAM and writing remain separate.

[Arrow IPC](docs/dataset/arrow.md) reads selected columns from indexed files or yields bounded batches from forward
streams. Its six-type uncompressed V5 profile preserves validity masks, exact int64 values and opaque metadata. Indexed
reads can skip excluded payloads; stream reads consume bodies in order. Both report their selected validation scope and
`integrity: "none"`. Dictionary, nested, compressed and other physical profiles remain unsupported.

[Kafka](docs/provider/kafka.md) adds one explicit-partition log client with bounded magic-2 records and bigint offsets.
Fresh Java/candidate full-byte comparisons passed both append/read directions on one plaintext broker; independent
Metadata4 success evidence and authored outcome/cleanup controls are separate. TLS/SASL, multiple brokers and the
current release's package/CI checks are not implied by that result. The client never reconnects or retries an uncertain
append.

[Glacier vaults](docs/provider/glacier.md) provide explicit native archive uploads, asynchronous retrieval jobs, bounded
completed-output sources, and multipart receipts. Applications retain IDs, approve retrieval costs, schedule polling,
and reconcile unknown publication outcomes. This optional client does not implement S3 Glacier storage classes or a
filesystem projection; source tests and independent service qualification remain separate evidence.
