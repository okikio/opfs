import { deepEqual, equal, throws } from "node:assert/strict";
import { it } from "node:test";
import { createCdxj, parseCdxj } from "../src/archive/wacz/cdxj.ts";

it("reads WARC locations from pywb-style decimal strings", () => {
  const rows = parseCdxj(
    'com,example)/ 20160225042329 {"url":"http://example.com/","filename":"example2.warc.gz","offset":"363","length":"1286","status":"200","extra":true}\n',
  );
  equal(rows.length, 1);
  const row = rows[0]!;
  deepEqual([row.filename, row.offset, row.length, row.status, row.fields.extra], [
    "example2.warc.gz",
    363,
    1286,
    200,
    true,
  ]);
});

it("writes sortable lines and bounds parsing before retaining another record", () => {
  const loc = { filename: "capture.warc.gz", offset: 12, length: 42 };
  const text = createCdxj([
    { ...loc, url: "https://example.com/b", date: "20261216010000" },
    { ...loc, url: "https://example.com/a", date: new Date("2026-12-16T01:00:00Z") },
  ]);
  deepEqual(parseCdxj(text).map((row) => row.key), ["com,example)/a", "com,example)/b"]);
  throws(() => parseCdxj(text, { maxRecords: 1 }), /record limit/u);
  throws(() => parseCdxj(text, { maxCharacters: 1 }), /character limit/u);
  throws(() => parseCdxj(text.replace('"offset":12', '"offset":"9007199254740993"')), /offset/u);
});
