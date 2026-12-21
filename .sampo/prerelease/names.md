---
npm/@okikio/opfs: minor
---

Rename entry points, types and functions so each name says what it is. The package is at 0.x, so the old names are
removed, not kept as aliases. Update your imports with the tables below.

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
`./gcs/types`, `./glacier/types`, `./netlify/types`, `./s3/types`, `./dataset/orc/types` and `./dataset/parquet/types`.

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
