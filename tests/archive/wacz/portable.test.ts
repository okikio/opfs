import { describe, it } from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { expect } from "@std/expect";
import { createByteSource } from "#src/source.ts";
import { createCdxj, openWacz } from "#src/archive/wacz/mod.ts";
import { gunzipBlock, ZIPNUM_FORMAT } from "#src/archive/wacz/zipnum.ts";
import { createZipStream } from "#src/archive/zip/write.ts";

const encoder = new TextEncoder();

describe("WACZ with STORED ZIP entries", () => {
  it("finds a capture in one ZipNum member, reads the complete multi-member index, and opens its WARC", async () => {
    const filename = "data.warc.gz";
    const date = "2026-12-21T00:00:00Z";
    const urls = ["https://example.com/a", "https://example.com/b"];
    const records = urls.map((url, index) => {
      const body = `record ${index}`;
      return new Uint8Array(gzipSync(
        `WARC/1.1\r\nWARC-Record-ID: <urn:test:${index}>\r\nWARC-Type: resource\r\nWARC-Date: ${date}\r\n` +
          `WARC-Target-URI: ${url}\r\nContent-Length: ${body.length}\r\n\r\n${body}\r\n\r\n`,
      ));
    });
    const index = createCdxj(urls.map((url, at) => ({
      url,
      date,
      filename,
      offset: at === 0 ? 0 : records[0]!.length,
      length: records[at]!.length,
    })));
    const lines = index.trimEnd().split("\n");
    const blocks = lines.map((line) => new Uint8Array(gzipSync(line + "\n")));
    const indexFile = "index.cdx.gz";
    const idx = [
      `!meta 0 ${JSON.stringify({ format: ZIPNUM_FORMAT, filename: indexFile })}`,
      ...lines.map((line, at) => {
        const member = blocks[at]!;
        return `${line.split(" {")[0]} ${
          JSON.stringify({
            offset: at === 0 ? 0 : blocks[0]!.length,
            length: member.length,
            digest: `sha256:${createHash("sha256").update(member).digest("hex")}`,
            filename: indexFile,
          })
        }`;
      }),
    ].join("\n") + "\n";
    const manifest = JSON.stringify({ profile: "data-package", wacz_version: "1.1.1", resources: [] });
    const bytes = new Uint8Array(
      await new Response(createZipStream([
        { name: "datapackage.json", source: encoder.encode(manifest) },
        { name: `archive/${filename}`, source: Uint8Array.of(...records[0]!, ...records[1]!) },
        { name: "indexes/index.idx", source: encoder.encode(idx) },
        { name: `indexes/${indexFile}`, source: Uint8Array.of(...blocks[0]!, ...blocks[1]!) },
      ])).arrayBuffer(),
    );
    const archive = await openWacz(createByteSource(bytes));
    expect(archive.zip.entries.every((entry) => entry.method === 0)).toBe(true);
    const found = await archive.findRecords(urls[1]!);
    expect(found.map((item) => item.url)).toEqual([urls[1]]);
    expect((await archive.readIndex()).map((item) => item.url)).toEqual(urls);
    const warc = await archive.openWarc(found[0]!.filename);
    const target = warc.entries.find((entry) => entry.offset === found[0]!.offset)!;
    expect(target.length).toBe(found[0]!.length);
    expect(new TextDecoder().decode((await warc.read(target.id)).bytes)).toBe("record 1");
  });

  it("rejects oversized, corrupt, and concatenated ZipNum blocks", async () => {
    const bytes = new Uint8Array(gzipSync("bounded block"));
    await expect(gunzipBlock(bytes, 2)).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(gunzipBlock(Uint8Array.of(...bytes, ...bytes), 1000)).rejects.toThrow("Data follows");
    bytes[bytes.length - 8] = bytes[bytes.length - 8]! ^ 1;
    await expect(gunzipBlock(bytes, 1000)).rejects.toMatchObject({ code: "checksum-mismatch" });
  });
});
