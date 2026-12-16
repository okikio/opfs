# @okikio/opfs

Read and write files through one TypeScript API, with storage supplied by browser OPFS, a host filesystem, an object
store, or a database. OPFS means Origin Private File System, the browser storage API that this package uses as its
file-and-directory model.

Each backend retains its own limits and guarantees. Before a write, use `inspect()` to see available capabilities and
`plan()` to check known constraints. These operations help the application choose a supported route; they do not make
every backend behave like a local disk.

## Follow a file operation

Application code normally calls `FileSystemType`, the filesystem returned by `openFileSystem()` or `createFileSystem()`.
It owns virtual paths, handles, cancellation, and the available fallbacks. The lower layers translate that request into
the selected backend's operations:

| Component           | Responsibility                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Client, when needed | Implements a wire protocol, such as S3 or Azure Blob REST.                                                               |
| Driver              | Implements backend operations and reports limits, requirements, optimizations, physical metrics, and resource ownership. |
| Adapter             | Translates the driver into the OPFS primitives required by `FileSystemType`.                                             |
| `FileSystemType`    | Provides the application's file API, including paths, handles, coordination, failure mapping, and planning.              |
| Optional bridge     | Lets another ecosystem use an existing `FileSystemType`, for example through an unstorage driver.                        |

A filesystem call travels through the adapter to the driver and, when needed, the protocol client. A bridge is a
separate consumer of the filesystem. Node, Deno, Bun, browser OPFS, IndexedDB, and SQLite do not need a separate
protocol client.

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

Native Google Cloud Storage is available through `gcs`, `driver/gcs`, and `adapter/gcs`. Its generation conditions stay
distinct from ETags. The optional `tus` and `transfer` modules support known-length, checkpoint-resumable uploads with
explicit session and source ownership. See [GCS](docs/gcs.md) and [transfer recovery](docs/transfer.md) for complete
examples and verification limits.

[S3 multipart continuation](docs/s3-transfer.md) persists an explicit session and reconciles retained parts after
restart. It also attributes a lost final acknowledgment through caller-owned session metadata. The caller must enforce
exclusive ownership of the key, keep the source immutable and save checkpoints atomically.
[Azure block continuation](docs/azure-transfer.md) follows the same checkpoint model while enforcing its captured
destination condition at publication. Azure has no safe uncommitted-block-only abort operation.

Optional [HTTP](docs/http.md), [WebDAV](docs/webdav.md), [Backblaze B2](docs/b2.md) and [OpenStack Swift](docs/swift.md)
subpaths keep authentication caller-owned and refuse unsupported protocol guarantees. WebDAV exposes a file driver; B2
and Swift use object drivers. HTTP exposes one revision-bound byte source. [WebHDFS](docs/webhdfs.md) adds guarded
NameNode/DataNode file access with explicit per-target authentication and conservative filesystem primitives.

[Cloudflare R2 and Workers KV bindings](docs/bindings.md) accept injected services without reading Worker globals. R2
exposes native object conditions and ranges. KV uses a caller-reserved prefix and retains its eventual consistency.
[IPFS gateway and CAR access](docs/ipfs.md) distinguishes gateway-trusted file bytes from complete SHA256-verified raw
blocks; neither a CID URL nor a CAR directory index alone verifies a UnixFS file.

To inspect selected archive members, compose a revision-bound [byte source](docs/source.md) with `archive/zip` or the
range-based ustar/PAX/GNU metadata reader in `archive/tar`. `view/zip` projects an opened ZIP into a read-only
filesystem and refuses ambiguous paths. [Archive documentation](docs/archive.md) explains supported profiles, work
budgets and checksum scope; partial bytes do not establish whole-member integrity.
[Independent extensions](docs/extensions.md) can supply public driver/source contracts, read-only adapters, bridges or
codecs without global registration.

For archive creation and one-shot streams, see [streaming TAR/PAX](docs/tar.md) and
[STORED ZIP32 creation](docs/zip.md). Their writer profiles are narrower than the ZIP reader.
[Native compression streams](docs/compression.md) compose gzip, zlib and raw DEFLATE with sequential TAR preview,
independently checking gzip/zlib footers. Raw decoder EOF alone does not establish structural completeness.

[CPIO previews](docs/cpio.md) index uncompressed newc/CRC archives and expose regular members through a read-only view.
[TAR views](docs/tar.md#browse-an-indexed-tar-as-a-read-only-filesystem) add the same strict namespace admission while
retaining TAR's header-only checksum scope. Both borrow their sources and refuse ambiguous paths before member reads.
[Google Drive](docs/drive.md) operates on native IDs and resumable sessions without pretending duplicate names form a
filesystem. [D1 bindings](docs/d1.md) store small files in a versioned SQL layout with bounded metadata-only directory
pages. The guides distinguish protocol/SQL fixture evidence from deployed-service verification.

[CAB inspection](docs/cab.md) reads uncompressed folder ranges and reports covering-block checksum scope.
[WARC inspection](docs/warc.md) previews stored capture blocks with separate optional whole-block digest checks.
[OneDrive](docs/onedrive.md) preserves drive/item IDs and native upload-session evidence; its capability URLs receive no
Graph credentials. These are documented profiles, with unsupported codecs and reconstruction kept explicit.

[OCI registry reads](docs/oci.md) verify complete manifest/blob bytes and distinguish server-trusted ranges from
privately retained immutable sources. They do not reconstruct an image filesystem or verify publisher signatures.

The optional [encryption profile](docs/encryption.md) authenticates selected ciphertext segments before archive access.
See [expansion status](docs/expansion.md) for implemented capabilities and the protocols and formats still planned.

MIME previews index strict CRLF message parts and decode bounded attachment ranges without rendering content. The 7z
reader indexes unencoded headers and reads single COPY streams; encoded headers and compressed/encrypted payloads remain
unsupported. See [MIME](docs/mime.md) and [7z](docs/seven.md) for costs and evidence.

FTP and explicit FTPS use injected socket/TLS capabilities for native metadata, streaming suffix reads and bounded
uploads. [MBOX](docs/mbox.md) exposes explicit mailbox preview conversion, and [ar](docs/ar.md) provides selected member
sources for nested package inspection. See [FTP](docs/ftp.md) for transport ownership and uncertain-publication
recovery.

[SFTP v3](docs/sftp.md) adds bounded native file extents over a caller-supplied authenticated SSH subsystem.
[BagIt](docs/bagit.md) inspects an explicit preservation inventory and verifies selected files without walking a host
filesystem. [Legacy ZIP password previews](docs/password.md) accept explicit password bytes; CRC success provides no
authentication.

[OCFL](docs/ocfl.md) resolves logical version states to explicit content sources and separates inventory/content fixity.
[WinZip AES STORED/DEFLATE](docs/aes.md) checks complete ciphertext before decrypting selected blocks; names remain
unauthenticated. [Dropbox](docs/dropbox.md) keeps native revision and upload-offset evidence. Optional native
Brotli/Zstandard streams use available host codecs without a fallback dependency; see
[compression](docs/compression.md).

## Drivers are independently useful

A driver is not an adapter with a new name. It owns backend mechanics that remain meaningful without `FileSystemType`.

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

`driver.inspect()` describes the backend. `FileSystemType.inspect()` adds the adapter translation and effective facade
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

`FileSystemType.plan()` combines the driver preflight with adapter and facade policy. Problems remain structured and
retain the layer that identified them. Human-readable messages are presentation data, not the machine contract.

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
    FileSystemType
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

See [docs/s3.md](./docs/s3.md) and [docs/azure.md](./docs/azure.md) for the protocol contracts.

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
Mountpoint/BlobFuse modes reject unsupported strong publication before I/O. See [host profiles](docs/host.md) for
complete examples, advanced declarations, and the explicit best-effort alternative.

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
FileSystemType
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
FileSystemType / native OPFS
```

`adapter/sqlite` does **not** implement this topology. It stores virtual filesystem records inside an already connected
SQLite database. A future SQLite VFS integration must implement the database engine's real VFS contract. It must not be
represented as an SQL bridge that only renames filesystem methods.

See [docs/ecosystems.md](./docs/ecosystems.md) for concrete Drizzle/db0/RxDB behavior.

## Bridges are real reverse contracts

A bridge starts from `FileSystemType` and implements an ecosystem contract. Direction metadata lives under
`integration/` and is not itself a bridge.

The package currently provides:

- `bridge/kv`: a small hierarchical key-value contract over any `FileSystemType`.
- `bridge/unstorage`: an unstorage Driver-shaped implementation over any `FileSystemType`.

The unstorage layout keeps `foo` and `foo:bar` distinct even though a normal filesystem path cannot be both a file and a
directory.

```text
unstorage
    |
bridge/unstorage
    |
FileSystemType
    |
any configured adapter/driver stack
```

`integration` definitions state which directions are real. RxDB, db0, and Drizzle currently remain honest one-way
integrations because a filesystem alone is not an RxStorage query/conflict/change-stream engine or a SQL engine.
Third-party packages can use `defineIntegration()` and the driver/adapter primitives without registering global state.

## Testing and benchmarks follow the layers

The [validation guide](./docs/validation.md) explains the permanent suites, runtime lanes, correctness oracles, and
benchmark comparisons. Local execution logs and investigation reports stay in ignored `.tmp/reports/` directories.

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

`bench/filesystem-provider.bench.ts` adds the same staircase above already-mounted AWS Mountpoint and Azure BlobFuse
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
mise run bench:run
mise run bench:providers
mise run prepare:browser && mise run bench:browser
OPFS_FUSE_BENCH=1 mise run test:clients   # requires external mounts
```

Mise tasks in `.mise/tasks/` own checks, runtime suites, package builds and benchmarks, and `mise.toml` pins the
runtimes and tools they use. GitHub Actions owns triggers, permissions, matrices, outputs and secrets, then calls those
same tasks. See [repository tooling](docs/tooling.md).

## Contributor guidance

Install the repository tools and shared engineering guidance from the lockfile.

```sh
mise install --locked
mise skills sync
```

Start with [AGENTS.md](AGENTS.md) for project rules. Mise links the shared skills and bundled guides into
`.agents/skills/`. To review a skill update, run `MISE_LOCKED=false mise skills upgrade engineering --dry-run`. Commit
the updated `mise.lock` after reviewing and applying an upgrade.

## Read next

- [Public API](./docs/api.md) explains filesystem, inspection, planning, driver, adapter, and bridge entrypoints.
- [Architecture](./docs/design.md) explains layer ownership, invariants, partitioning, metrics, and lifecycle.
- [Adapters and drivers](./docs/adapters.md) explains the first-party translation/backend matrix and extension
  contracts.
- [Ecosystems](./docs/ecosystems.md) explains unstorage, RxDB, db0, Drizzle, SQLite direction, and reverse bridge
  constraints.
- [Environments](./docs/environments.md) explains browser realms, Deno, Bun, Node, and server coordination.
- [Providers](./docs/providers.md) explains Testcontainers and provider/filesystem baseline benchmarks.
- [Validation](./docs/validation.md) defines the release gates and this repository's test matrix.
- [Sources](./docs/sources.md) records the standards and upstream contracts used by the implementation.
- [Releasing](./docs/releasing.md) explains release and registry publication.

## Releases

Use the [Sampo release workflow](docs/releasing.md) to author explanatory release notes, synchronize package versions,
inspect exact artifacts, and publish with independent JSR/npm receipts and fresh public-consumer checks.

[LZ4](docs/lz4.md) decodes bounded modern frames; complete content checksum evidence requires EOF. [Box](docs/box.md)
preserves native versions and distinguishes pending upload commits from final file receipts.
[Internet Archive ARC](docs/arc.md) exposes exact physical capture blocks with explicit producer framing.

[Git loose objects](docs/git.md) verify complete SHA-1/SHA-256 object bytes before exposing private payload ranges and
inert tree names. Packs, refs and traversal remain outside that profile.
