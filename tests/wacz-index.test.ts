import { equal, rejects } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { it } from "node:test";
import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { openWacz } from "../src/archive/wacz/mod.ts";
import { createZipStream } from "../src/archive/zip/write.ts";
import { createByteSource } from "../src/source.ts";

const index = "indexes/index.cdxj";
const path = "archive/capture.warc.gz";

async function packageBytes(filename = "capture.warc.gz", offset = 0, badHash = false) {
  const file = gzipSync(
    "WARC/1.1\r\nWARC-Record-ID: <urn:test:record>\r\nWARC-Date: 2026-12-16T01:00:00Z\r\n" +
      "WARC-Type: resource\r\nContent-Length: 5\r\n\r\nhello\r\n\r\n",
  );
  const cdxj = Buffer.from(
    "com,example)/ 20261216010000 " +
      JSON.stringify({ url: "https://example.com/", filename, length: file.length, offset }) + "\n",
  );
  const resources = [[path, file], [index, cdxj]] as const;
  const manifest = Buffer.from(JSON.stringify({
    profile: "data-package",
    wacz_version: "1.1.1",
    resources: resources.map(([path, data]) => ({
      path,
      bytes: data.length,
      hash: "sha256:" + (badHash ? "0".repeat(64) : createHash("sha256").update(data).digest("hex")),
    })),
  }));
  const zip = createZipStream([
    ...resources.map(([name, source]) => ({ name, source })),
    { name: "datapackage.json", source: manifest },
  ]);
  return createByteSource(new Uint8Array(await new Response(zip).arrayBuffer()));
}

it("resolves a CDXJ row to its declared stored WARC member", async () => {
  const archive = await openWacz(await packageBytes(), index);
  equal(archive.captures[0]?.url, "https://example.com/");
  await archive.verifyResource(path);
  await archive.verifyResource(index);
  const record = await archive.openRecord(0);
  equal(new TextDecoder().decode((await record.read(0)).bytes), "hello");
  await rejects(archive.openRecord(1), /ordinal/u);
});

it("refuses unsafe names, missing declarations, and out-of-range extents", async () => {
  const unsafe = await openWacz(await packageBytes("../capture.warc.gz"), index);
  await rejects(unsafe.openRecord(0), /simple gzip WARC filename/u);
  const missing = await openWacz(await packageBytes("missing.warc.gz"), index);
  await rejects(missing.openRecord(0), /manifest resource/u);
  const extent = await openWacz(await packageBytes("capture.warc.gz", 1), index);
  await rejects(extent.openRecord(0), /extent/u);
});

it("checks the selected resource digest independently of its preview", async () => {
  const archive = await openWacz(await packageBytes("capture.warc.gz", 0, true), index);
  equal((await archive.openRecord(0)).entries.length, 1);
  await rejects(archive.verifyResource(path), /SHA-256/u);
});
