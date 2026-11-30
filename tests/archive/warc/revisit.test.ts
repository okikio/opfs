import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { createByteSource } from "../../../src/source.ts";
import { openWarc } from "../../../src/archive/warc/mod.ts";
import {
  createResponseRecord,
  createRevisitRecord,
  createWarcStream,
  getPayloadDigest,
  IDENTICAL_PAYLOAD_PROFILE,
  type WarcWrittenType,
} from "../../../src/archive/warc/write.ts";
import { type CdxjInputType, openWacz } from "../../../src/archive/wacz/mod.ts";
import { createWaczStream } from "../../../src/archive/wacz/write.ts";

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const collect = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

// Bytes that gzip cannot shrink, like a real image, so a revisit is visibly smaller than the capture.
const logo = new Uint8Array(4096).map((_, at) => (at * 2654435761) >>> 24);
const captures = ["https://example.com/a/logo.png", "https://example.com/b/logo.png", "https://example.com/c/logo.png"]
  .map((url, at) => ({
    url,
    status: 200,
    headers: [["Content-Type", "image/png"]] as [string, string][],
    body: logo,
    date: `2026-11-24T10:00:0${at}Z`,
  }));

/** Writes the captures, turning repeated bodies into revisit records, and returns the WARC and its reports. */
async function getWarc(): Promise<{ bytes: Uint8Array; written: WarcWrittenType[] }> {
  const seen = new Map<string, WarcWrittenType>();
  const written: WarcWrittenType[] = [];
  async function* records() {
    for (const capture of captures) {
      const original = seen.get(getPayloadDigest(capture.body));
      yield original === undefined ? createResponseRecord(capture) : createRevisitRecord({ ...capture, original });
    }
  }
  const bytes = await collect(createWarcStream(records(), {
    compression: "gzip",
    onRecord: (record) => {
      written.push(record);
      if (record.type === "response" && record.payloadDigest) seen.set(record.payloadDigest, record);
    },
  }));
  return { bytes, written };
}

describe("WARC revisit records", () => {
  it("writes repeated bodies once and points the revisits at the first capture", async () => {
    const { bytes, written } = await getWarc();
    expect(written.map((record) => record.type)).toEqual(["response", "revisit", "revisit"]);
    const first = written[0]!;
    for (const revisit of written.slice(1)) {
      // The revisit shares the original's payload digest, so a CDXJ line built from it groups with the original.
      expect(revisit.payloadDigest).toBe(first.payloadDigest);
      expect(revisit.status).toBe(200);
      expect(revisit.mime).toBe("image/png");
      expect(revisit.length).toBeLessThan(first.length);
    }
    const warc = await openWarc(createByteSource(bytes));
    const entry = warc.entries[1]!;
    const fields = Object.fromEntries(entry.fields.map((field) => [field.name, field.value]));
    expect(entry.type).toBe("revisit");
    expect(fields["WARC-Profile"]).toBe(IDENTICAL_PAYLOAD_PROFILE);
    expect(fields["WARC-Refers-To"]).toBe(first.recordId);
    expect(fields["WARC-Refers-To-Target-URI"]).toBe(captures[0]!.url);
    expect(fields["WARC-Refers-To-Date"]).toBe(first.date);
    expect(fields["WARC-Truncated"]).toBe("length");
    expect(fields["WARC-Payload-Digest"]).toBe(first.payloadDigest);
    // The block keeps the response head only, and the reader does not resolve revisits.
    expect(entry.size).toBe(encode("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\n\r\n").length);
    expect(entry.readable).toBe(false);
  });

  it("refuses an original without a payload digest", () => {
    expect(() =>
      createRevisitRecord({
        ...captures[1]!,
        original: {
          recordId: "<urn:uuid:x>",
          targetUri: undefined,
          date: "2026-11-24T10:00:00Z",
          payloadDigest: undefined,
        },
      })
    ).toThrow("payload digest");
  });

  it("indexes revisits as replayable captures in a WACZ", async () => {
    const { bytes, written } = await getWarc();
    const index: CdxjInputType[] = written.map((record) => ({
      url: record.targetUri!,
      date: record.date,
      filename: "data.warc.gz",
      offset: record.offset,
      length: record.length,
      status: record.status!,
      digest: record.payloadDigest!,
      ...(record.type === "revisit" ? { mime: "warc/revisit" } : { mime: record.mime! }),
    }));
    const wacz = await openWacz(createByteSource(
      await collect(createWaczStream({
        warcs: [{ name: "data.warc.gz", source: bytes }],
        index,
        pages: captures.map((capture) => ({ url: capture.url, ts: capture.date })),
      })),
    ));
    const report = await wacz.verify({ digests: { subtle: crypto.subtle } });
    expect(report.errors).toEqual([]);
    expect(report.records).toBe(3);
    // Only the original holds a block to hash; revisits are metadata.
    expect(report.digests).toBe(1);
  });
});
