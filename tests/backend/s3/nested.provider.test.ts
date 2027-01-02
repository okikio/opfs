/** Verify the mounted write and conflict against a real Silo endpoint. @module */
import { it } from "node:test";
import { decodeBase64 } from "@std/encoding/base64";
import { openCryptomator } from "#src/crypto/cryptomator/mod.ts";
import fixtures from "../../fixtures/cryptomator/independent.json" with { type: "json" };
import { expect } from "@std/expect";
import { openSeven } from "#src/archive/seven/mod.ts";
import { writeSeven } from "#src/archive/seven/write.ts";
import { createS3Client } from "#src/backend/s3/client.ts";
import { openS3Nested } from "#src/backend/s3/nested.ts";
import { compressStream } from "#src/codec/native.ts";
import { createByteSource, openObjectSource } from "#src/source.ts";
import { openSilo } from "./silo.ts";

it("reopens a 7z and gzip replacement and refuses a stale mounted writer on Silo", async () => {
  await using fixture = await openSilo();
  const client = createS3Client(fixture);
  const key = "stack.7z";
  const note = new Blob(["before"]).stream();
  const compressed = await new Response(compressStream(note, "gzip", { portableCompression: "fixed" })).bytes();
  // Keep an original filename and timestamp in the gzip header. The compressed body is unchanged.
  const header = Uint8Array.of(31, 139, 8, 8, 5, 4, 3, 2, 0, 3, 97, 0);
  const gzip = new Uint8Array(await new Blob([header, compressed.slice(10)]).arrayBuffer());
  const sibling = Uint8Array.of(0, 127, 255);
  const inner = writeSeven([{ name: "note.gz", bytes: gzip }]);
  const outer = writeSeven([{ name: "inner.7z", bytes: inner }, { name: "sibling", bytes: sibling }]);
  const metadata = { fixture: "mounted-write" };
  await client.put(key, outer, { mediaType: "application/x-7z-compressed", metadata });
  const layers = [
    { format: "7z", member: "inner.7z" },
    { format: "7z", member: "note.gz" },
    { format: "gzip" },
  ] as const;
  const view = { name: "note.txt" };
  await using first = await openS3Nested(client, key, layers, view);
  await using stale = await openS3Nested(client, key, layers, view);
  expect(await first.readText("/note.txt")).toBe("before");
  await first.writeFile("/note.txt", "first edit");
  await expect(stale.writeFile("/note.txt", "stale edit")).rejects.toMatchObject({ cause: { status: 412 } });
  await first.writeFile("/note.txt", "second edit");
  await using reopened = await openS3Nested(client, key, layers, view);
  expect(await reopened.readText("/note.txt")).toBe("second edit");
  expect(await client.head(key)).toMatchObject({ mediaType: "application/x-7z-compressed", metadata });
  const result = await openSeven(await openObjectSource(client, key));
  expect((await result.read(1)).bytes).toEqual(sibling);
  const child = await openSeven(createByteSource((await result.read(0)).bytes));
  expect((await child.read(0)).bytes.slice(0, header.length)).toEqual(header);
});

it("replaces the decoded contents of a resolved Cryptomator object inside a 7z on Silo", async () => {
  const original = fixtures.fixtures.find(({ id }) => id === "length-17")!;
  const bytes = new TextEncoder();
  await using vault = await openCryptomator(bytes.encode(fixtures.configuration), decodeBase64(fixtures.key), {
    subtle: globalThis.crypto.subtle,
  });
  await using fixture = await openSilo();
  const client = createS3Client(fixture);
  const key = "vault.7z";
  const archive = writeSeven([{ name: "content.c9r", bytes: decodeBase64(original.ciphertext) }]);
  await client.put(key, archive);
  const layers = [
    { format: "7z", member: "content.c9r" },
    { format: "cryptomator", vault, random: globalThis.crypto },
  ] as const;
  await using mounted = await openS3Nested(client, key, layers);
  expect(await mounted.readFile("/file")).toEqual(decodeBase64(original.original));
  const replacement = Uint8Array.from({ length: 32769 }, (_, index) => (index * 11) & 255);
  await mounted.writeFile("/file", replacement);
  await using reopened = await openS3Nested(client, key, layers);
  expect(await reopened.readFile("/file")).toEqual(replacement);
});

it("publishes an emptied and subsequently restored COPY member on Silo", async () => {
  await using fixture = await openSilo();
  const client = createS3Client(fixture);
  const key = "empty.7z";
  const layers = [{ format: "7z", member: "notes" }] as const;
  await client.put(key, writeSeven([{ name: "notes", bytes: Uint8Array.of(7) }]));
  await using first = await openS3Nested(client, key, layers);
  await using stale = await openS3Nested(client, key, layers);
  await first.writeFile("/file", new Uint8Array());
  await expect(stale.writeFile("/file", "stale")).rejects.toMatchObject({ cause: { status: 412 } });
  await using emptied = await openS3Nested(client, key, layers);
  expect(await emptied.readFile("/file")).toEqual(new Uint8Array());
  await emptied.writeFile("/file", "restored");
  await using reopened = await openS3Nested(client, key, layers);
  expect(await reopened.readText("/file")).toBe("restored");
});
