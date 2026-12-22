import { describe, it } from "node:test";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import {
  createFormatLedger,
  createLz4Decoder,
  createLz4SequenceDecoder,
  createParallelLz4Decoder,
  serveLz4BlockWorker,
} from "#src/codec/lz4/mod.ts";
import fixture from "#tests/fixtures/lz4/dictionary.json" with { type: "json" };
import controls from "#tests/fixtures/lz4/independent.json" with { type: "json" };
import { expectBytes } from "#tests/harness/bytes.ts";

const dictionary = decodeBase64(fixture.dictionary);
const plain = decodeBase64(fixture.plain);
const independent = decodeBase64(fixture.independent);

function source(wire: Uint8Array, size = 5) {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === wire.length) return controller.close();
      const end = Math.min(offset + size, wire.length);
      controller.enqueue(wire.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
}

describe("LZ4 external dictionaries", () => {
  for (const profile of ["independent", "linked", "untagged"] as const) {
    it(`resolves and snapshots the correct preset for ${profile} blocks`, async () => {
      const buffered = new Uint8Array(65536 + 501);
      buffered.fill(11);
      buffered.set(dictionary, buffered.length - dictionary.length);
      const ids: (number | undefined)[] = [];
      const input = source(decodeBase64(fixture[profile]), 1);
      const decoder = createLz4Decoder(input, {
        outputChunkBytes: 17,
        dictionary(id) {
          ids.push(id);
          return buffered;
        },
      });
      const reader = decoder.stream.getReader();
      const bytes = new Uint8Array(plain.length);
      try {
        const first = await reader.read();
        bytes.set(first.value!);
        let offset = first.value!.length;
        buffered.fill(0);
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          bytes.set(next.value, offset);
          offset += next.value.length;
        }
        expect(offset).toBe(plain.length);
      } finally {
        reader.releaseLock();
      }
      expectBytes(bytes, plain, profile);
      expect(ids).toEqual([profile === "untagged" ? undefined : fixture.id]);
      expect(await decoder.finished).toMatchObject({
        integrity: "checksum-verified",
        verifiedBlocks: 3,
        work: { decodedBytes: plain.length },
      });
      expect((await decoder.finished).header?.dictionaryId).toBe(ids[0]);
      expect(input.locked).toBe(false);
    });
  }

  it("admits a tagged dictionary only after the header checksum passes", async () => {
    const corrupt = independent.slice();
    corrupt[18] ^= 1; // header includes both optional fields.
    let calls = 0;
    const decoder = createLz4Decoder(source(corrupt), {
      dictionary() {
        calls++;
        return dictionary;
      },
    });
    await expect(new Response(decoder.stream).arrayBuffer()).rejects.toMatchObject({ code: "checksum-mismatch" });
    expect(calls).toBe(0);

    const ledger = createFormatLedger();
    const missing = createLz4Decoder(source(independent, 1), { dictionary: () => undefined, ledger });
    await expect(new Response(missing.stream).arrayBuffer()).rejects.toMatchObject({ code: "unsupported-profile" });
    expect(ledger.inspect()).toMatchObject({ sourceBytes: 19, decodedBytes: 0, outputBytes: 0 });
  });

  it("distinguishes the tagged dictionary ID zero from an absent ID", async () => {
    const ids: (number | undefined)[] = [];
    const input = source(decodeBase64(controls.controls["dictionary-zero"]));
    const decoder = createLz4Decoder(input, {
      dictionary(id) {
        ids.push(id);
        return new Uint8Array();
      },
    });
    expect((await new Response(decoder.stream).arrayBuffer()).byteLength).toBe(18);
    expect(ids).toEqual([0]);
    expect((await decoder.finished).header?.dictionaryId).toBe(0);
  });

  it("reports the footer checksum failure for the wrong dictionary", async () => {
    const altered = dictionary.slice().fill(0);
    const decoder = createLz4Decoder(source(independent), { dictionary: () => altered });
    await expect(new Response(decoder.stream).arrayBuffer()).rejects.toMatchObject({ code: "checksum-mismatch" });
    await expect(decoder.finished).rejects.toMatchObject({ code: "checksum-mismatch" });
  });

  it("resets the preset and linked history between sequence members", async () => {
    const mixed = new Blob([decodeBase64(fixture.linked), independent, decodeBase64(fixture.untagged)]);
    const ids: (number | undefined)[] = [];
    const decoder = createLz4SequenceDecoder(mixed.stream(), {
      dictionary(id) {
        ids.push(id);
        return dictionary;
      },
    });
    const bytes = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
    expect(bytes.length).toBe(3 * plain.length);
    for (let at = 0; at < bytes.length; at += plain.length) expectBytes(bytes.subarray(at, at + plain.length), plain);
    expect(ids).toEqual([fixture.id, fixture.id, undefined]);
    expect(await decoder.finished).toMatchObject({ frames: 3, verifiedFrames: 3, blocks: 9 });
  });

  for (const transport of ["transfer", "shared"] as const) {
    it(`gives each independent block Worker its preset with ${transport}`, async () => {
      let jobs = 0;
      let closed = 0;
      const decoder = createParallelLz4Decoder(source(independent), {
        dictionary: () => dictionary,
        transport,
        createWorker() {
          const { port1, port2 } = new MessageChannel();
          const stop = serveLz4BlockWorker(port2);
          port1.start();
          port2.start();
          return {
            addEventListener: port1.addEventListener.bind(port1),
            removeEventListener: port1.removeEventListener.bind(port1),
            postMessage(message: unknown, transfers?: Transferable[] | StructuredSerializeOptions) {
              const { previous } = message as { previous: Uint8Array };
              expect(previous.length).toBe(dictionary.length);
              jobs++;
              port1.postMessage(message, Array.isArray(transfers) ? transfers : transfers?.transfer ?? []);
            },
            terminate() {
              stop();
              port1.close();
              port2.close();
              closed++;
            },
          };
        },
      });
      expectBytes(new Uint8Array(await new Response(decoder.stream).arrayBuffer()), plain);
      expect(await decoder.finished).toMatchObject({ verifiedBlocks: 3, integrity: "checksum-verified" });
      expect({ jobs, closed }).toEqual({ jobs: 3, closed: 2 });
      expect(dictionary.length).toBeGreaterThan(0);
    });
  }
});
