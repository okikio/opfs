/** Exercise writable format composition through the real S3 client and a deterministic transport. @module */
import { it } from "node:test";
import { expect } from "@std/expect";
import { openSeven } from "#src/archive/seven/mod.ts";
import { type NestedLayerType, openNested } from "#src/archive/nested.ts";
import { writeSeven } from "#src/archive/seven/write.ts";
import { createS3Client } from "#src/backend/s3/client.ts";
import { compressStream, decompressStream } from "#src/codec/native.ts";
import { type ByteSource, createByteSource, openObjectSource } from "#src/source.ts";

function stream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new Blob([new Uint8Array(bytes).buffer]).stream();
}

async function zip(bytes: Uint8Array) {
  return await new Response(compressStream(stream(bytes), "gzip", { portableCompression: "fixed" })).bytes();
}

it("replaces a gzip member inside nested 7z archives and refuses a stale publication", async () => {
  const key = "bundle.7z";
  const text = new TextEncoder();
  const readText = new TextDecoder();
  const other = Uint8Array.of(0, 255, 10);
  async function bundle(note: string) {
    return writeSeven([
      { name: "inner.7z", bytes: writeSeven([{ name: "note.gz", bytes: await zip(text.encode(note)) }]) },
      { name: "other.bin", bytes: other },
    ]);
  }

  let saved = await bundle("before");
  let revision = '"initial"';
  let publications = 0;
  const client = createS3Client({
    endpoint: "https://fixture.invalid",
    bucket: "tests",
    region: "us-east-1",
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
    fetch: async (input, options) => {
      const request = new Request(input, options);
      if (request.method === "HEAD") {
        return new Response(null, { headers: { etag: revision, "content-length": String(saved.length) } });
      }
      if (request.headers.get("if-match") !== revision) return new Response(null, { status: 412 });
      if (request.method === "PUT") {
        publications++;
        saved = await request.bytes();
        revision = '"updated"';
        return new Response(null, { headers: { etag: revision } });
      }
      expect(request.method).toBe("GET");
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.get("range") ?? "");
      if (!range) throw new Error("Expected a conditional byte range.");
      const first = Number(range[1]), last = Number(range[2]);
      return new Response(saved.slice(first, last + 1), {
        status: 206,
        headers: { "content-range": `bytes ${first}-${last}/${saved.length}`, etag: revision },
      });
    },
  });
  async function snapshot() {
    const stat = await client.head(key);
    if (stat?.etag === undefined) throw new Error("A strong ETag is required for this replacement.");
    const source = await openObjectSource({
      capabilities: client.capabilities,
      head: async () => stat,
      get: client.get.bind(client),
    }, key);
    return { source, etag: stat.etag };
  }
  async function read(source: ByteSource) {
    const outer = await openSeven(source);
    const member = await outer.read(0);
    const inner = await openSeven(createByteSource(member.bytes));
    const notes = await inner.read(0);
    const gzip = decompressStream(stream(notes.bytes), "gzip", { native: { backend: "pure" } });
    expect(member.integrity).toBe("crc32-verified");
    expect(notes.integrity).toBe("crc32-verified");
    expect((await outer.read(1)).bytes).toEqual(other);
    return readText.decode(await new Response(gzip).bytes());
  }

  const before = await snapshot();
  expect(await read(before.source)).toBe("before");
  const replaced = await bundle("after");
  expect((await client.put(key, replaced, { ifMatch: before.etag })).etag).toBe('"updated"');
  await expect(client.put(key, replaced, { ifMatch: before.etag })).rejects.toMatchObject({ status: 412 });
  expect(publications).toBe(1);
  await expect(read(before.source)).rejects.toMatchObject({ status: 412 });
  expect(await read((await snapshot()).source)).toBe("after");
});

it("rebuilds a deep stack iteratively within a cumulative budget", async () => {
  const layers: NestedLayerType[] = Array.from({ length: 40 }, () => ({ format: "gzip" }));
  const original = new Uint8Array([1, 2, 3]);
  const changed = new Uint8Array([9, 8, 7, 6]);
  let packed: Uint8Array = original;
  for (const _ of layers) packed = await zip(packed);
  const limits = { maxBytes: 64 * 1024, maxWorkBytes: 1024 * 1024 };
  const mounted = await openNested(packed, layers, limits);
  expect(mounted.bytes).toEqual(original);
  const rebuilt = await mounted.replace(changed);
  expect((await openNested(rebuilt, layers, limits)).bytes).toEqual(changed);
  await expect(openNested(packed, layers, { ...limits, maxWorkBytes: packed.length })).rejects
    .toMatchObject({ code: "budget-exceeded" });
});

it("keeps an empty member addressable when the last COPY stream disappears and returns", async () => {
  const layers = [{ format: "7z", member: "file" }] as const;
  const limits = { maxBytes: 65536, maxWorkBytes: 262144 };
  const original = Uint8Array.of(9, 13, 27);
  const initial = writeSeven([
    { name: "directory", kind: "directory" },
    { name: "file", bytes: original },
    { name: "other-empty", bytes: new Uint8Array() },
  ]);
  const opened = await openNested(initial, layers, limits);
  const empty = await opened.replace(new Uint8Array());
  const archive = await openSeven(createByteSource(empty));
  expect(archive.packs).toEqual([]);
  expect(archive.entries.map(({ name, kind, size }) => [name, kind, size])).toEqual([
    ["directory", "directory", 0],
    ["file", "file", 0],
    ["other-empty", "file", 0],
  ]);
  const emptied = await openNested(empty, layers, limits);
  expect(emptied.bytes).toEqual(new Uint8Array());
  const restored = await emptied.replace(original);
  expect((await openNested(restored, layers, limits)).bytes).toEqual(original);
});
