import { deepEqual, equal, rejects } from "node:assert/strict";
import { it } from "node:test";
import { Buffer } from "node:buffer";
import { gzipSync } from "node:zlib";
import { openWarcGzipRecord } from "#src/archive/warc/range.ts";
import { createByteSource } from "#src/source.ts";

function record(body: string, id: string): Buffer {
  return Buffer.from(
    "WARC/1.1\r\nWARC-Record-ID: <urn:test:" + id + ">\r\n" +
      "WARC-Date: 2026-12-16T01:00:00Z\r\nWARC-Type: resource\r\n" +
      "Content-Length: " + Buffer.byteLength(body) + "\r\n\r\n" + body + "\r\n\r\n",
  );
}

it("uses the external compressed extent to seek to one independently encoded record", async () => {
  const first = gzipSync(record("first", "one"));
  const second = gzipSync(record("second", "two"));
  const source = createByteSource(Buffer.concat([first, second]));
  const reads: number[][] = [];
  const archive = await openWarcGzipRecord({
    ...source,
    read(offset, length, options) {
      reads.push([offset, length]);
      return source.read(offset, length, options);
    },
  }, { offset: first.length, length: second.length });
  deepEqual(reads, [[first.length, second.length]]);
  equal(archive.entries[0]?.recordId, "<urn:test:two>");
  equal(new TextDecoder().decode((await archive.read(0)).bytes), "second");
});

it("refuses corrupt compression and more than one decoded record", async () => {
  const packed = gzipSync(record("selected", "one"));
  packed[packed.length - 8]! ^= 1;
  await rejects(openWarcGzipRecord(createByteSource(packed), { offset: 0, length: packed.length }));
  const prefixed = Buffer.concat([gzipSync(new Uint8Array()), gzipSync(record("selected", "one"))]);
  await rejects(
    openWarcGzipRecord(createByteSource(prefixed), { offset: 0, length: prefixed.length }),
    /Data follows the compressed stream/,
  );
  const both = gzipSync(Buffer.concat([record("one", "one"), record("two", "two")]));
  await rejects(
    openWarcGzipRecord(createByteSource(both), { offset: 0, length: both.length }),
    /count|limit|one record/i,
  );
});
