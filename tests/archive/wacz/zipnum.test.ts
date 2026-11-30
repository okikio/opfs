import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { expect } from "@std/expect";
import { createByteSource } from "../../../src/source.ts";
import { openZip } from "../../../src/archive/zip/mod.ts";
import { createResponseRecord, createWarcStream } from "../../../src/archive/warc/write.ts";
import { type CdxjInputType, createCdxj, openWacz, surt } from "../../../src/archive/wacz/mod.ts";
import { checkZipnum } from "../../../src/archive/wacz/verify.ts";
import { createWaczStream } from "../../../src/archive/wacz/write.ts";
import {
  createZipnum,
  findBlocks,
  parseZipnum,
  ZIPNUM_FORMAT,
  ZIPNUM_MIN_BYTES,
  type ZipnumBlockType,
} from "../../../src/archive/wacz/zipnum.ts";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const collect = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

/** CDXJ text for `count` captures of `count` different URLs, already sorted. */
function getLines(count: number): string {
  return createCdxj(Array.from({ length: count }, (_, at) => ({
    url: `https://example.com/page/${String(at).padStart(4, "0")}`,
    date: "2026-11-24T10:00:00Z",
    filename: "data.warc.gz",
    offset: at * 100,
    length: 100,
    status: 200,
  })));
}

/** A crawl of `count` pages: one gzip WARC, its index inputs and the page list. */
async function getCrawl(count: number) {
  const index: CdxjInputType[] = [];
  const urls = Array.from({ length: count }, (_, at) => `https://example.com/p${String(at).padStart(3, "0")}`);
  const warc = await collect(createWarcStream(
    urls.map((url, at) =>
      createResponseRecord({
        url,
        status: 200,
        headers: [["Content-Type", "text/html"]],
        body: encode(`<p>${at}</p>`),
        date: "2026-11-24T10:00:00Z",
      })
    ),
    {
      compression: "gzip",
      onRecord: (record) =>
        index.push({
          url: record.targetUri!,
          date: record.date,
          filename: "data.warc.gz",
          offset: record.offset,
          length: record.length,
          status: record.status!,
          mime: record.mime!,
          digest: record.payloadDigest!,
        }),
    },
  ));
  return { warc, index, pages: urls.map((url) => ({ url, ts: "2026-11-24T10:00:00Z" })) };
}

describe("ZipNum compressed CDXJ index", () => {
  it("splits sorted lines into gzip blocks named by their first key", async () => {
    const cdxj = getLines(10);
    const zipnum = await createZipnum(cdxj, { blockLines: 4 });
    const lines = cdxj.trim().split("\n");
    expect(zipnum.blocks.map((block) => block.key)).toEqual(
      [lines[0], lines[4], lines[8]].map((line) => line!.slice(0, line!.indexOf(" {"))),
    );
    // A multi-member gzip file inflates to the original text, as gzip(1) and zlib read it.
    expect(new TextDecoder().decode(gunzipSync(zipnum.data))).toBe(cdxj);
    for (const [at, block] of zipnum.blocks.entries()) {
      const member = zipnum.data.subarray(block.offset, block.offset + block.length);
      expect(block.digest).toBe(`sha256:${createHash("sha256").update(member).digest("hex")}`);
      expect(new TextDecoder().decode(gunzipSync(member)).trim().split("\n")).toEqual(lines.slice(at * 4, at * 4 + 4));
    }
    const idx = zipnum.index.trim().split("\n");
    expect(idx[0]).toBe(`!meta 0 ${JSON.stringify({ format: ZIPNUM_FORMAT, filename: "index.cdx.gz" })}`);
    expect(idx.length).toBe(4);
    expect(parseZipnum(zipnum.index)).toEqual({ filename: "index.cdx.gz", blocks: zipnum.blocks });
  });

  it("finds every block that can hold a key, including runs that cross a block edge", () => {
    const blocks: ZipnumBlockType[] = ["a)/ 1", "b)/ 1", "b)/ 3", "c)/ 1", "e)/ 1"].map((key, at) => ({
      key,
      offset: at,
      length: 1,
      filename: "index.cdx.gz",
    }));
    const keys = (key: string) => findBlocks(blocks, key).map((block) => block.key);
    // "b)/" lines can end the "a)/" block and fill the next two.
    expect(keys("b)/")).toEqual(["a)/ 1", "b)/ 1", "b)/ 3"]);
    expect(keys("a)/")).toEqual(["a)/ 1"]);
    expect(keys("d)/")).toEqual(["c)/ 1"]);
    expect(keys("f)/")).toEqual(["e)/ 1"]);
    expect(keys("0)/")).toEqual([]);
    expect(findBlocks([], "a)/")).toEqual([]);
  });

  it("refuses an idx file of another format and block lines that cannot locate a block", () => {
    expect(() => parseZipnum('!meta 0 {"format":"cdx-gzip-0.1"}\n')).toThrow("is not cdxj-gzip-1.0");
    expect(() => parseZipnum('com,a)/ 1 {"offset":-1,"length":4}\n')).toThrow("offset must be");
    expect(() => parseZipnum("com,a)/ 1\n")).toThrow("has no JSON");
  });

  it("writes index.cdx.gz STORED and index.idx DEFLATED, and finds records by URL", async () => {
    const crawl = await getCrawl(12);
    const bytes = await collect(createWaczStream({
      warcs: [{ name: "data.warc.gz", source: crawl.warc }],
      index: crawl.index,
      pages: crawl.pages,
      indexFormat: "zipnum",
      indexBlockLines: 3,
    }));
    const zip = await openZip(createByteSource(bytes));
    const methods = Object.fromEntries(zip.entries.map((entry) => [entry.name, entry.method]));
    expect(methods["indexes/index.cdx.gz"]).toBe(0);
    expect(methods["indexes/index.idx"]).toBe(8);
    expect(methods["indexes/index.cdxj"]).toBeUndefined();
    const wacz = await openWacz(createByteSource(bytes));
    const report = await wacz.verify();
    expect(report.errors).toEqual([]);
    expect(report.valid).toBe(true);
    expect(report.records).toBe(12);
    expect(report.blocks).toBe(4);
    for (const page of crawl.pages) {
      const found = await wacz.findRecords(page.url);
      expect(found.map((record) => record.url)).toEqual([page.url]);
      expect(found[0]!.key).toBe(surt(page.url));
    }
    expect(await wacz.findRecords("https://example.com/missing")).toEqual([]);
    expect((await wacz.readIndex()).length).toBe(12);
  });

  it("chooses the compressed form only once the index text is large", async () => {
    const crawl = await getCrawl(3);
    const small = await openZip(createByteSource(
      await collect(createWaczStream({
        warcs: [{ name: "data.warc.gz", source: crawl.warc }],
        index: crawl.index,
        pages: crawl.pages,
      })),
    ));
    expect(small.entries.some((entry) => entry.name === "indexes/index.cdxj")).toBe(true);
    // Pad each line's JSON past the threshold without adding records.
    const padding = "x".repeat(Math.ceil(ZIPNUM_MIN_BYTES / 3));
    const large = await openZip(createByteSource(
      await collect(createWaczStream({
        warcs: [{ name: "data.warc.gz", source: crawl.warc }],
        index: crawl.index.map((record) => ({ ...record, fields: { note: padding } })),
        pages: crawl.pages,
      })),
    ));
    expect(large.entries.some((entry) => entry.name === "indexes/index.idx")).toBe(true);
    expect(large.entries.some((entry) => entry.name === "indexes/index.cdxj")).toBe(false);
  });

  it("reports blocks that do not match their idx lines", async () => {
    const zipnum = await createZipnum(getLines(6), { blockLines: 2 });
    const check = async (text: string, data = zipnum.data, method = 0) => {
      const errors: string[] = [];
      const passed = await checkZipnum({
        name: "indexes/index.idx",
        text,
        getData: (name) => name === "index.cdx.gz" ? { method, size: data.length } : undefined,
        readData: (_name, offset, length) => Promise.resolve(data.slice(offset, offset + length)),
        maxBytes: 1024 * 1024,
      }, errors);
      return { passed, errors };
    };
    expect(await check(zipnum.index)).toEqual({ passed: 3, errors: [] });
    const lines = zipnum.index.trim().split("\n");
    const second = JSON.parse(lines[2]!.slice(lines[2]!.indexOf(" {") + 1));
    const tampered = (change: Record<string, unknown>, key = zipnum.blocks[1]!.key) =>
      [lines[0], lines[1], `${key} ${JSON.stringify({ ...second, ...change })}`, lines[3]].join("\n");
    expect((await check(tampered({ digest: `sha256:${"0".repeat(64)}` }))).errors).toEqual([
      "indexes/index.idx block 2 digest does not match its bytes.",
    ]);
    expect((await check(tampered({}, "com,example)/page/9999 20261124100000"))).errors).toContain(
      "indexes/index.idx block 2 key is not the key of its first line.",
    );
    expect((await check(tampered({ offset: second.offset + 1 }))).errors[0]).toContain("starts at");
    expect((await check(zipnum.index, zipnum.data, 8)).errors[0]).toContain("is compressed in the ZIP");
    expect((await check([lines[0], lines[1]].join("\n"))).errors).toEqual([
      `indexes/index.idx blocks end at ${
        zipnum.blocks[1]!.offset
      }, but indexes/index.cdx.gz has ${zipnum.data.length} bytes.`,
    ]);
  });
});
