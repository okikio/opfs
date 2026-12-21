# Read and write WARC files

`openWarc()` indexes WARC 1.0 and 1.1 records, plain or `.warc.gz`. `createWarcStream()` from `archive/warc/write`
writes them. To package WARC files for replay, see [WACZ](wacz.md).

`openWarc()` indexes uncompressed WARC 1.0 and 1.1 records, and `.warc.gz` files with one record per gzip member. You
can list capture metadata and read a selected byte range without retrieving every stored block. The record's numeric
`id` is its position in this file. A WARC record ID or target URI can occur more than once and never replaces another
entry in the index. WARC specifies globally unique record IDs; preserving a duplicate does not certify its semantic
validity.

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

The application supplies `warcBytes: ArrayBuffer` from a file, download or another storage source. The reader borrows
the source and never closes it. A multi-range index requires the source's `stability` declaration, as supplied by
`createBlobSource()`, or explicit `allowUnverifiedSource: true`. An identity string alone does not establish stability.
If accepting unverified bytes, the caller accepts that the index and later reads can refer to different contents.

The stored block can include an embedded HTTP status line, headers and body. `Content-Length` in the WARC header counts
that complete block in **bytes**. Embedded HTTP lengths and delimiter-like bytes never establish record boundaries. The
WARC `Content-Type` describes the block, such as `application/http`; it is not the captured HTTP entity's media type.
The reader never executes archived content, follows a URL, creates a path, decodes HTTP transfer/content encoding, or
claims that a partial block is a complete web page.

## Interpret the index and failures

The index preserves ordered field names and unfolded values. Only surrounding ASCII space/tab is trimmed; continuation
lines join with one space. Core singleton fields repeated with any casing fail. Repeated `WARC-Concurrent-To` fields and
unknown extension fields remain ordered. Unknown extension repeatability is not guessed. Duplicate record IDs remain
separate ordinals. Version-specific URI values, dates and encoded words remain uninterpreted strings. Required fields,
record ID bracket/scheme shape, field syntax, UTF-8, exact byte extents and CRLF framing are checked; this is not a
complete ISO semantic validator of dates, URI schemes, per-type required fields or RFC 2047 encoded words.

`readable: false` marks revisit records, segmented records, continuation records and unknown record types. Their
metadata is available, but `read()` and `verifyBlock()` reject them with `unsupported-profile`. No reference resolver or
segment assembler is installed. A `truncated` value records a producer's capture-truncation marker. Even a verified
block can be only a captured prefix of the original resource.

ARC, WACZ (see [WACZ](wacz.md)) and a file gzipped as one member are not read here. ARC has its own descriptor and
framing rules; support is not implied by WARC support.

## Read `.warc.gz` files

When the file starts with the gzip magic bytes, `openWarc()` reads it as a series of gzip members with one record each,
the layout WARC 1.1 annex D describes and most crawlers write. `archive.compression` is `"gzip"`.

Each entry has `offset` and `length`. For a plain file they cover the record's header, block and separator. For
`.warc.gz` they cover the record's gzip member. These are the coordinates that CDXJ indexes store, so you can go from an
index line to a record without scanning:

```ts
const archive = await openWarc(source, { maxDecodedBytes: 512 * 1024 * 1024 });
const entry = archive.entries.find((entry) => entry.offset === line.offset);
```

Gzip stores no compressed member length. OPFS follows each member's DEFLATE blocks through the final block and validates
CRC-32 and ISIZE before recording the boundary. The reader keeps any already acquired suffix for the next member, so the
index reads each compressed byte once. Gzip signature bytes inside a compressed payload have no effect on the boundary.
The decoder uses TypeScript and Web Streams and also works without host decompression.

| Cost of a `.warc.gz` operation | Plain file             | `.warc.gz`                                    |
| ------------------------------ | ---------------------- | --------------------------------------------- |
| `openWarc()`                   | headers only           | every member decoded once                     |
| `read(id, { offset, length })` | the requested bytes    | that record's member decoded                  |
| memory                         | header lookahead, read | bounded codec buffers plus the selected bytes |

Set `maxDecodedBytes` to at least the uncompressed size of the file for `openWarc()`. A read of a `.warc.gz` record
returns `integrity: "gzip-member"`: the member's CRC-32 and ISIZE were checked while decoding. It detects accidental
corruption, not tampering. One member that holds several records fails with `unsupported-profile`; decompress such a
file first. A truncated or corrupt member fails with `invalid-archive`.

## Write WARC files

`createWarcStream(records, options)` returns a `ReadableStream` of WARC 1.1 records. Records are pulled only as the
output is read.

```ts
import { createWarcStream } from "@okikio/opfs/archive/warc/write";

const stream = createWarcStream([{
  type: "response",
  targetUri: "https://example.com/",
  contentType: "application/http; msgtype=response",
  block: new TextEncoder().encode("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<h1>Hi</h1>"),
}], {
  compression: "gzip",
  onRecord: (record) => console.log(record.recordId, record.offset, record.length),
});
await fs.writeFile("/capture.warc.gz", stream);
```

| Field                 | Default or rule                                                       |
| --------------------- | --------------------------------------------------------------------- |
| `WARC-Record-ID`      | `<urn:uuid:...>` from `crypto.randomUUID()`                           |
| `WARC-Date`           | time of writing, UTC, to the second                                   |
| `WARC-Block-Digest`   | `sha256:` Base32 for `Uint8Array` blocks; none for streamed blocks    |
| `WARC-Payload-Digest` | `sha256:` Base32 of the HTTP body, for `application/http` byte blocks |
| `Content-Length`      | the block size; a streamed block needs `size`, and a mismatch errors  |
| other fields          | `fields`, in order; fields the writer sets are refused                |

Values that contain CR, LF or another control character are refused, so a URL cannot add header lines. The block is the
bytes you give it. With `compression: "gzip"` each record is one gzip member. The writer uses the portable DEFLATE
encoder if the host has no gzip encoder.

Base32 digests are written without `=` padding. Python's `warcio` pads SHA-256 values with `====`; the WACZ verifier
treats the two spellings as equal.

### HTTP records

`createResponseRecord()` and `createRequestRecord()` build the `application/http` block from parts, in the order the
headers were on the wire:

```ts
import { createRequestRecord, createResponseRecord, createWarcStream } from "@okikio/opfs/archive/warc/write";

const stream = createWarcStream([
  createRequestRecord({ url: "https://example.com/", headers: [["User-Agent", "crawler"]] }),
  createResponseRecord({ url: "https://example.com/", status: 200, headers: [["Content-Type", "text/html"]], body }),
], { compression: "gzip", onRecord: (r) => console.log(r.status, r.mime, r.payloadDigest) });
```

For an `application/http` byte block, the writer reads the start line and `Content-Type`, writes `WARC-Payload-Digest`
over the body, and reports `status`, `mime` and `payloadDigest` to `onRecord`. Those are the `status`, `mime` and
`digest` fields of a CDXJ line, so an index needs no second pass over the WARC. The payload is the body as recorded; a
chunked body is hashed with its chunk framing.

### Write repeated bodies once

A crawl fetches the same bytes many times. `createRevisitRecord()` writes a WARC 1.1 `revisit` record with the
`identical-payload-digest` profile: the new status line and headers, no body, and a pointer to the earlier record that
holds the body. Keep the earlier records' `onRecord` reports by payload digest, and check each new body with
`getPayloadDigest()`, which computes the same `sha256:<base32>` value the writer does:

```ts
import {
  createResponseRecord,
  createRevisitRecord,
  createWarcStream,
  getPayloadDigest,
  type WarcWrittenType,
} from "@okikio/opfs/archive/warc/write";

const seen = new Map<string, WarcWrittenType>();
async function* records() {
  for await (const capture of captures) { // { url, status, headers, body, date }
    const original = seen.get(getPayloadDigest(capture.body));
    yield original === undefined ? createResponseRecord(capture) : createRevisitRecord({ ...capture, original });
  }
}
const stream = createWarcStream(records(), {
  compression: "gzip",
  onRecord: (r) => {
    if (r.type === "response" && r.payloadDigest) seen.set(r.payloadDigest, r);
  },
});
```

A revisit record carries these fields, as WARC 1.1 section 6.7.2 asks:

| Field                       | Value                                                              |
| --------------------------- | ------------------------------------------------------------------ |
| `WARC-Profile`              | `http://netpreserve.org/warc/1.1/revisit/identical-payload-digest` |
| `WARC-Refers-To`            | the original's `WARC-Record-ID`                                    |
| `WARC-Refers-To-Target-URI` | the original's `WARC-Target-URI`                                   |
| `WARC-Refers-To-Date`       | the original's `WARC-Date`                                         |
| `WARC-Payload-Digest`       | the original's payload digest, not a digest of the empty body      |
| `WARC-Truncated`            | `length`: the body was left out on purpose                         |

`onRecord` reports the revisit's `status` and `mime` from its head, and the original's `payloadDigest`, so a CDXJ line
for it is complete. A record option `payloadDigest` sets `WARC-Payload-Digest` directly; `createRevisitRecord()` uses
it. The reader lists revisits but does not resolve them: `entry.readable` is `false`, and `read()` refuses them.

### Split a crawl across files

`createSegments(records, { maxSegmentBytes })` starts a new WARC file between records once the current one reaches
`maxSegmentBytes`, so no record is split. Files are named `segment-000001.warc.gz` and up, each opens with a `warcinfo`
record, and `onRecord` adds the `filename` each record landed in. See [WACZ](wacz.md#stream-a-crawl-into-a-wacz) for the
full crawl-to-WACZ flow. The output is valid only after the stream ends without error, so write to a temporary name and
rename after success.

A malformed length, missing field, invalid header or separator fails with `invalid-archive`. Recognized ARC signatures,
an unsupported version line or unsupported selected content fail with `unsupported-profile`. Policy failures use
`budget-exceeded`, digest mismatches use `checksum-mismatch`, and caller range mistakes use `RangeError`. Source and
crypto failures retain their original errors. An `AbortSignal` reaches every source read and is checked after hashing;
WebCrypto hashing itself cannot be interrupted. No bytes from a cancelled read are returned.

## Verify a bounded complete block

Digest checking is optional and explicit. Supply the application's crypto capability:

```ts
import { createBlobSource } from "@okikio/opfs/source";
import { openWarc } from "@okikio/opfs/archive/warc";

export async function verify(warcBytes: ArrayBuffer, subtle: Pick<SubtleCrypto, "digest">): Promise<void> {
  const archive = await openWarc(createBlobSource(new Blob([warcBytes])));
  const proof = await archive.verifyBlock(0, { subtle, maxVerifyBytes: 1024 * 1024 });
  console.log(proof.integrity, proof.algorithm, proof.work); // stored-block-digest
}
```

This checks `WARC-Block-Digest` over the complete stored block only. The accepted verification profile is `sha1:` or
`sha256:` followed by uppercase RFC 4648 Base32. `=` padding, which warcio writes, is accepted and ignored. Unsupported
or missing digest representations fail verification without making the record unindexable. `verifyBlock` does not check
`WARC-Payload-Digest`: an HTTP entity, revisit reference or assembled logical payload may differ from the stored block.
A WACZ's `verify({ digests })` checks the payload digest of HTTP responses; see
[WACZ record digests](wacz.md#record-digests). A matching hash detects corruption; it does not authenticate the archive
or its author. SHA-1 support exists for archival interoperability, not security trust.

WebCrypto's digest API is not a streaming hash. Verification materializes the entire block and makes a fixed local copy
for crypto admission. `maxVerifyBytes` defaults to 1 MiB and cannot exceed 16 MiB. Temporary memory can include the
source result, the local copy and the crypto implementation's internal storage. Verification counts internal block bytes
as `decodedBytes`; it returns no payload and records `outputBytes: 0`. A normal `read()` charges both decoded and
returned output bytes. Both operations charge source bytes and requests before source acquisition. Share a `ledger`
across open, read and verification calls to enforce an aggregate work allowance.

Opening defaults to 10,000 records, 64 KiB per header, 8 KiB per physical line, 128 fields per record and 4 MiB
cumulative header bytes. Lookahead reads at most 1 KiB at a time; it can include a prefix of a block, and those bytes
count as source work. Large blocks are otherwise skipped by offset. Header bytes count as decoded work. General archive
defaults are 64 MiB source bytes, 4,096 requests, 64 MiB decoded bytes and 16 MiB returned output per operation. These
independent policies can stop an operation before its record-count ceiling. The index retains objects and strings
proportional to admitted metadata, not the sizes of skipped blocks. These are implementation/caller safety policies, not
WARC limits.

The framing and field policy follows the primary
[WARC 1.0 specification](https://iipc.github.io/warc-specifications/specifications/warc-format/warc-1.0/) and
[WARC 1.1 specification](https://iipc.github.io/warc-specifications/specifications/warc-format/warc-1.1/). Fixture
provenance and reproduction instructions live in `tests/fixtures/warc/README.md`. Independent producer evidence covers
the saved fixtures; authored corruptions exercise refusal and budget behavior rather than full WARC conformance.

## Open a gzip record by compressed extent

Use `openWarcGzipRecord()` from `@okikio/opfs/archive/warc/gzip` when a CDXJ index or capture system gives the
compressed offset and length of one record. Pass those coordinates against the same stable source used to build the
index. The reader fetches only that extent, checks the gzip footer, and opens one bounded decoded WARC record. The
returned record can use the existing metadata, block preview, and digest operations.

An incorrect length, a corrupt gzip footer, or multiple records in the extent cause the open to fail. The decoded record
is retained in memory, with the normal archive output limit of 16 MiB by default. To find a record without scanning
earlier compressed members, obtain its coordinates from the index first.
