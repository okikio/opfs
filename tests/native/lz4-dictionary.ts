/** Verify the public whole-frame dictionary path against the independent liblz4 corpus. @module */
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import { createLz4Decoder, createLz4SequenceDecoder } from "#src/codec/lz4/mod.ts";
import type { Native } from "#src/native/types.ts";
import fixture from "#tests/fixtures/lz4/dictionary.json" with { type: "json" };
import zero from "#tests/fixtures/lz4/independent.json" with { type: "json" };

function chunks(wire: Uint8Array, size: number) {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === wire.length) return controller.close();
      const end = Math.min(wire.length, offset + size);
      controller.enqueue(wire.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

async function collect(stream: ReadableStream<Uint8Array>) {
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function lz4NativeDictionaries(native: Native) {
  const dictionary = decodeBase64(fixture.dictionary);
  const plain = decodeBase64(fixture.plain);
  const oversized = new Uint8Array(70 * 1024);
  oversized.fill(0xde);
  oversized.set(dictionary, oversized.length - dictionary.length);
  const ids: (number | undefined)[] = [];
  const resolve = (id: number | undefined) => {
    ids.push(id);
    return oversized;
  };

  for (const name of ["independent", "linked", "untagged"] as const) {
    const wire = decodeBase64(fixture[name]);
    const decoder = createLz4Decoder(chunks(wire, 3), {
      native,
      frameBackend: "native",
      dictionary: resolve,
      outputChunkBytes: 17,
    });
    expect(await collect(decoder.stream)).toEqual(plain);
    const completed = await decoder.finished;
    expect(completed.header?.dictionaryId).toBe(name === "untagged" ? undefined : fixture.id);
    expect(completed.work).toMatchObject({ decodedBytes: plain.length, outputBytes: plain.length });
  }
  expect(ids).toEqual([fixture.id, fixture.id, undefined]);

  ids.length = 0;
  const skippable = Uint8Array.of(0x50, 0x2a, 0x4d, 0x18, 1, 0, 0, 0, 0xff);
  const sequence = createLz4SequenceDecoder(
    new Blob([decodeBase64(fixture.independent), skippable, decodeBase64(fixture.untagged)]).stream(),
    { native, sequenceBackend: "native", dictionary: resolve },
  );
  const both = new Uint8Array(plain.length * 2);
  both.set(plain);
  both.set(plain, plain.length);
  expect(await collect(sequence.stream)).toEqual(both);
  expect(ids).toEqual([fixture.id, undefined]);
  expect(await sequence.finished).toMatchObject({ frames: 2, verifiedFrames: 2, skippedFrames: 1 });

  ids.length = 0;
  const legacy = Uint8Array.of(2, 33, 76, 24, 2, 0, 0, 0, 16, 97);
  const mixed = createLz4SequenceDecoder(
    new Blob([legacy, decodeBase64(fixture.independent), legacy, skippable, decodeBase64(fixture.untagged)]).stream(),
    { native, sequenceBackend: "native", allowLegacy: true, dictionary: resolve },
  );
  expect(await collect(mixed.stream)).toEqual(new Uint8Array([97, ...plain, 97, ...plain]));
  expect(ids).toEqual([fixture.id, undefined]);
  expect(await mixed.finished).toMatchObject({ frames: 2, verifiedFrames: 2, legacyFrames: 2, skippedFrames: 1 });

  const bad = decodeBase64(fixture.independent);
  const headerEnd = 7 + (bad[4]! & 8 ? 8 : 0) + 4;
  const headerOnlyLast = bad[headerEnd - 1]!;
  bad[headerEnd - 1] = headerOnlyLast ^ 1;
  const noCallback = createLz4Decoder(chunks(bad, 2), {
    native,
    frameBackend: "native",
    dictionary: () => {
      throw new Error("The dictionary hook ran before verifying the descriptor.");
    },
  });
  await expect(collect(noCallback.stream)).rejects.toMatchObject({ code: "checksum-mismatch" });
  await expect(noCallback.finished).rejects.toMatchObject({ code: "checksum-mismatch" });

  const source = chunks(decodeBase64(fixture.linked), 17);
  const missing = createLz4Decoder(source, { native, frameBackend: "native", dictionary: () => undefined });
  await expect(collect(missing.stream)).rejects.toMatchObject({ code: "unsupported-profile" });
  await expect(missing.finished).rejects.toMatchObject({ code: "unsupported-profile" });
  expect(source.locked).toBe(false);

  let requests = 0;
  const later = createLz4SequenceDecoder(
    new Blob([decodeBase64(fixture.independent), decodeBase64(fixture.linked)]).stream(),
    { native, sequenceBackend: "native", dictionary: () => ++requests === 1 ? dictionary : undefined },
  );
  const reader = later.stream.getReader();
  const prefix = new Uint8Array(plain.length);
  let written = 0;
  try {
    await expect((async () => {
      while (true) {
        const next = await reader.read();
        if (next.done) return;
        prefix.set(next.value, written);
        written += next.value.length;
      }
    })()).rejects.toMatchObject({ code: "unsupported-profile" });
    expect(written).toBe(plain.length);
    expect(prefix).toEqual(plain);
    await expect(later.finished).rejects.toMatchObject({ code: "unsupported-profile" });
  } finally {
    reader.releaseLock();
  }

  // Keep the low-level pause observable across a repeated final-span offer.
  using raw = native.createLz4FrameDecoder!();
  raw.dictionary!.enable();
  const idZero = decodeBase64(zero.controls["dictionary-zero"]);
  const pause = raw.offer!(idZero, 32, true);
  expect(pause).toMatchObject({ status: "dictionary", dictionaryId: 0, decodedBytes: 0, bytes: new Uint8Array() });
  const suffix = idZero.subarray(pause.read);
  expect(raw.offer!(suffix, 32, true)).toMatchObject({ status: "dictionary", dictionaryId: 0, read: 0 });
  raw.dictionary!.provide(new Uint8Array());
  const grant = raw.offer!(suffix, 32, true);
  if (grant.status !== "admit") throw new Error("Expected stored block admission after choosing the preset.");
  const complete = raw.offer!(suffix.subarray(grant.read), 32, true, grant.decodedBlockBytes);
  expect(complete.status).toBe("done");
  expect(complete.bytes).toEqual(
    Uint8Array.of(76, 90, 52, 32, 115, 109, 97, 108, 108, 0, 255, 112, 97, 121, 108, 111, 97, 100),
  );
}
