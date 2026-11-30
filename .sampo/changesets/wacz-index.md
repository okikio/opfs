---
npm/@okikio/opfs: minor
---

Find one capture in a large WACZ without reading its whole index, store repeated bodies once, and check each record's
own digests.

**Compressed CDXJ index.** `createWaczStream()` takes `indexFormat`. With `"zipnum"`, the sorted CDXJ lines go into gzip
blocks of 256 lines in `indexes/index.cdx.gz` (STORED), and `indexes/index.idx` lists each block's first key, offset,
length and sha256. This is the `cdxj-gzip-1.0` layout that Browsertrix Crawler writes and ReplayWeb.page reads. The
default, `"auto"`, writes it once the CDXJ text reaches 50,000 bytes and a plain `index.cdxj` below that.

```ts
import { createWaczStream } from "@okikio/opfs/archive/wacz/write";

createWaczStream({ warcs, index, pages, indexFormat: "zipnum", indexBlockLines: 256 });
```

**Lookup by URL.** `wacz.getRecords(url)` returns the CDXJ records for one URL, oldest first. With `index.idx` it reads
that small file once and then only the one or two blocks that can hold the URL, checking each block's digest. Plain
indexes are read whole once and kept.

```ts
import { openWacz } from "@okikio/opfs/archive/wacz";

const wacz = await openWacz(source);
const [first] = await wacz.getRecords("https://example.com/");
```

`@okikio/opfs/archive/wacz/zipnum` exposes `createZipnum`, `parseZipnum` and `findBlocks` for other tools.

**Revisit records.** `createRevisitRecord({ ...capture, original })` writes a WARC 1.1 `revisit` record with the
`identical-payload-digest` profile: the new response head, no body, and `WARC-Refers-To`, `WARC-Refers-To-Target-URI`,
`WARC-Refers-To-Date` and `WARC-Truncated: length`. `original` is the earlier record's `onRecord` report.
`getPayloadDigest(body)` returns the same `sha256:<base32>` value the writer computes, to find repeats before writing. A
new record option, `payloadDigest`, sets `WARC-Payload-Digest` directly.

```ts
const seen = new Map<string, WarcWrittenType>(); // filled from onRecord
const original = seen.get(getPayloadDigest(capture.body));
const record = original ? createRevisitRecord({ ...capture, original }) : createResponseRecord(capture);
```

**Record digests in `verify()`.** `wacz.verify({ digests: { subtle: crypto.subtle } })` hashes each indexed record and
compares `WARC-Block-Digest` with the block and `WARC-Payload-Digest` with the HTTP body. Records over `maxVerifyBytes`
(default 1 MiB), chunked responses and revisits are not hashed. Without `digests`, nothing is hashed, as before.
`verify()` also checks every compressed index block, and reports two pages that share an `id`.

| Report field | Counts                                                           |
| ------------ | ---------------------------------------------------------------- |
| `blocks`     | compressed index blocks that matched their `index.idx` line, new |
| `digests`    | records whose WARC digests matched, new; zero without `digests`  |

**Padded Base32.** `WarcArchiveType.verifyBlock()` now accepts `WARC-Block-Digest` values with `=` padding, as warcio
writes them.

**Module layout.** `archive/wacz` types are also on `@okikio/opfs/archive/wacz/types`. The checks are public on advanced
entries: `archive/wacz/_verify` (`checkReplay`, `checkZipnum`), `archive/wacz/_digest` and `archive/wacz/_manifest`
(`checkManifest`). The main entry exports the same names as before.
