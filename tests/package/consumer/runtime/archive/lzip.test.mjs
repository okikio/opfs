/** Confirm the new buffered entry point is callable from a clean install. */
import { rejects } from "node:assert/strict";
import { it } from "node:test";
import { openLzip, readLzipBuffered, writeLzip, writeLzipBuffered } from "@okikio/opfs/archive/lzip";
import { createByteSource } from "@okikio/opfs/source";
import { createEmbeddedWasmNative } from "@okikio/opfs/native/embedded";
import { createRawEmbeddedWasmNative } from "@okikio/opfs/native/embedded-raw";
import { assertBytes, fromBase64 } from "../../bytes.mjs";
import fixture from "../../data/archive/lzip.json" with { type: "json" };

it("reads a selected buffered Lzip member from the installed archive leaf", async () => {
  const second = fromBase64(fixture.wire).subarray(60);
  const expected = new TextEncoder().encode("Second member with a distinct dictionary code.\n");
  assertBytes(await readLzipBuffered(second, { maxOutputBytes: 47 }), expected);
  await rejects(readLzipBuffered(second, { maxOutputBytes: 46 }), /output policy/u);
});

it("writes readable Lzip members from the installed archive leaf", async () => {
  const input = new TextEncoder().encode("installed Lzip writer");
  const packets = await Array.fromAsync(writeLzip(createByteSource(input), { memberBytes: 12 }));
  if (packets.length !== 2) throw new Error("Packed Lzip writer changed its member boundaries.");
  assertBytes(await readLzipBuffered(packets[0]), input.subarray(0, 12));
  assertBytes(await readLzipBuffered(packets[1]), input.subarray(12));
});

it("writes a complete buffered Lzip archive from the installed archive leaf", async () => {
  const input = Uint8Array.of(0, 128, 255, 4, 5, 6, 7);
  const output = await writeLzipBuffered(input, { memberBytes: 3 });
  const first = fromBase64(fixture.writer);
  assertBytes(output.subarray(0, first.length), first);
  const index = await openLzip(createByteSource(output));
  for (const part of [0, 1, 2]) {
    assertBytes(await index.read(part), input.subarray(part * 3, part * 3 + 3));
  }
  await rejects(writeLzipBuffered(input, { memberBytes: 3, maxOutputBytes: output.length - 1 }), /output limit/u);
});

for (const [delivery, open] of [["inline", createRawEmbeddedWasmNative], ["gzip", createEmbeddedWasmNative]]) {
  for (const variant of ["scalar", "simd"]) {
    it(`reads and writes Lzip members with installed ${delivery} ${variant} Wasm`, async () => {
      using native = await open(variant);
      if (!native.readLzipMember) throw new Error("Packed Wasm lacks the Lzip member kernel.");
      const second = fromBase64(fixture.wire).subarray(60);
      const expected = new TextEncoder().encode("Second member with a distinct dictionary code.\n");
      assertBytes(await readLzipBuffered(second, { native, maxOutputBytes: 47 }), expected);
      if (!native.writeLzipMember) throw new Error("Packed Wasm lacks the Lzip writer.");
      const source = createByteSource(Uint8Array.of(0, 128, 255));
      const [member] = await Array.fromAsync(writeLzip(source, { native, maxOutputBytes: 39 }));
      assertBytes(member, fromBase64(fixture.writer));
    });
  }
}
