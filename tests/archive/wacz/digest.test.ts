import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { expect } from "@std/expect";
import { createByteSource } from "../../../src/source.ts";
import { base32 } from "../../../src/archive/warc/header.ts";
import { createResponseRecord, createWarcStream, type WarcWriteRecordType } from "../../../src/archive/warc/write.ts";
import { type CdxjInputType, openWacz } from "../../../src/archive/wacz/mod.ts";
import { createWaczStream } from "../../../src/archive/wacz/write.ts";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const collect = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());
const sha256 = (bytes: Uint8Array): Uint8Array => new Uint8Array(createHash("sha256").update(bytes).digest());

const page = { url: "https://example.com/", ts: "2026-11-24T10:00:00Z" };

/** Packs one plain WARC into a WACZ. `change` edits the WARC bytes after the index is taken. */
async function getWacz(records: WarcWriteRecordType[], change?: (warc: Uint8Array) => void): Promise<Uint8Array> {
  const index: CdxjInputType[] = [];
  const warc = await collect(createWarcStream(records, {
    onRecord: (record) =>
      record.targetUri && index.push({
        url: record.targetUri,
        date: record.date,
        filename: "data.warc",
        offset: record.offset,
        length: record.length,
      }),
  }));
  change?.(warc);
  return await collect(createWaczStream({ warcs: [{ name: "data.warc", source: warc }], index, pages: [page] }));
}

/** A hand-written plain WARC response whose digests use `=` padding, as warcio writes them. */
function getPadded(): Uint8Array {
  const http = encode("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nhello");
  const body = http.subarray(http.length - 5);
  const header = [
    "WARC/1.1",
    "WARC-Type: response",
    "WARC-Record-ID: <urn:uuid:00000000-0000-4000-8000-000000000001>",
    "WARC-Date: 2026-11-24T10:00:00Z",
    `WARC-Target-URI: ${page.url}`,
    "Content-Type: application/http; msgtype=response",
    `WARC-Block-Digest: sha256:${base32(sha256(http))}====`,
    `WARC-Payload-Digest: sha256:${base32(sha256(body))}====`,
    `Content-Length: ${http.length}`,
  ].join("\r\n");
  return new Uint8Array([...encode(`${header}\r\n\r\n`), ...http, ...encode("\r\n\r\n")]);
}

describe("WACZ record digests", () => {
  const response = createResponseRecord({
    url: page.url,
    status: 200,
    headers: [["Content-Type", "text/html"]],
    body: encode("<h1>Hi</h1>"),
    date: page.ts,
  });

  it("hashes each indexed record only when verify gets Web Crypto", async () => {
    const wacz = await openWacz(createByteSource(await getWacz([response])));
    expect((await wacz.verify()).digests).toBe(0);
    const report = await wacz.verify({ digests: { subtle: crypto.subtle } });
    expect(report.errors).toEqual([]);
    expect(report.digests).toBe(1);
  });

  it("reports a record whose bytes changed after it was written", async () => {
    // Flip one byte of the body. The manifest hashes the changed file, so only the WARC digests can tell.
    const bytes = await getWacz([response], (warc) => {
      const at = new TextDecoder().decode(warc).indexOf("<h1>Hi");
      warc[at + 4] = "X".charCodeAt(0);
    });
    const report = await (await openWacz(createByteSource(bytes))).verify({ digests: { subtle: crypto.subtle } });
    expect(report.errors.some((error) => error.startsWith("WARC-Block-Digest at data.warc:0+"))).toBe(true);
    expect(report.errors.some((error) => error.startsWith("WARC-Payload-Digest at data.warc:0+"))).toBe(true);
    expect(report.valid).toBe(false);
  });

  it("accepts padded Base32 digests and leaves records over the size limit unhashed", async () => {
    const warc = getPadded();
    const index: CdxjInputType[] = [{
      url: page.url,
      date: page.ts,
      filename: "data.warc",
      offset: 0,
      length: warc.length,
    }];
    const bytes = await collect(
      createWaczStream({ warcs: [{ name: "data.warc", source: warc }], index, pages: [page] }),
    );
    const wacz = await openWacz(createByteSource(bytes));
    const report = await wacz.verify({ digests: { subtle: crypto.subtle } });
    expect(report.errors).toEqual([]);
    expect(report.digests).toBe(1);
    expect((await wacz.verify({ digests: { subtle: crypto.subtle, maxVerifyBytes: 8 } })).digests).toBe(0);
  });

  it("does not judge the payload digest of a chunked response", async () => {
    const chunked = createResponseRecord({
      url: page.url,
      status: 200,
      headers: [["Transfer-Encoding", "chunked"]],
      body: encode("5\r\nhello\r\n0\r\n\r\n"),
      date: page.ts,
    });
    // Replace the computed payload digest with one over the decoded body, as some writers do.
    const decoded = `sha256:${base32(sha256(encode("hello")))}`;
    const report = await (await openWacz(createByteSource(await getWacz([{ ...chunked, payloadDigest: decoded }]))))
      .verify({ digests: { subtle: crypto.subtle } });
    expect(report.errors).toEqual([]);
    expect(report.digests).toBe(1);
  });
});
