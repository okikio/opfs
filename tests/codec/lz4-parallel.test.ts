import { describe, it } from "node:test";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import { expectBytes } from "#tests/harness/bytes.ts";
import {
  createFormatLedger,
  createParallelLegacyLz4Decoder,
  createParallelLz4Decoder,
  createParallelLz4SequenceDecoder,
  serveLz4BlockWorker,
} from "#src/codec/lz4/mod.ts";
import linked from "#tests/fixtures/lz4/independent.json" with { type: "json" };
import fixture from "#tests/fixtures/lz4/parallel.json" with { type: "json" };

const wire = decodeBase64(fixture.wire);
const firstEnd = fixture.blockEnds[0]!;

/** A fresh message channel exercises the real service and both buffer contracts without starting a thread. */
function endpoints(mode: "decode" | "silent" | "early-reply" = "decode") {
  let opened = 0;
  let retired = 0;
  let posted = 0;
  const createWorker = () => {
    opened++;
    const { port1, port2 } = new MessageChannel();
    if (mode === "decode") serveLz4BlockWorker(port2);
    if (mode === "early-reply") {
      port2.onmessage = ({ data }) => port2.postMessage({ sequence: data.sequence, shared: true });
    }
    port1.start();
    port2.start();
    return {
      addEventListener: port1.addEventListener.bind(port1),
      removeEventListener: port1.removeEventListener.bind(port1),
      postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
        const transfer = Array.isArray(options) ? options : options?.transfer;
        posted++;
        port1.postMessage(message, transfer ?? []);
      },
      terminate() {
        retired++;
        port1.close();
        port2.close();
      },
    };
  };
  return { createWorker, counts: () => ({ opened, retired, posted }) };
}

for (const transport of ["transfer", "shared"] as const) {
  describe(`parallel LZ4 block admission with ${transport}`, () => {
    it("rejects a nonterminal short legacy block after publishing only the admitted prefix", async () => {
      const workers = endpoints();
      // Two one-byte literal blocks, with the first illegally short for a nonterminal block.
      const source = new Blob([Uint8Array.of(2, 33, 76, 24, 2, 0, 0, 0, 16, 97, 2, 0, 0, 0, 16, 98)]).stream();
      const decoder = createParallelLegacyLz4Decoder(source, { ...workers, transport });
      const reader = decoder.stream.getReader();
      try {
        expect((await reader.read()).value).toEqual(Uint8Array.of(97));
        await expect(reader.read()).rejects.toThrow("Only the last legacy LZ4 block may be short.");
        await expect(decoder.finished).rejects.toThrow("Only the last legacy LZ4 block may be short.");
      } finally {
        reader.releaseLock();
      }
      expect(workers.counts()).toEqual({ opened: 1, retired: 1, posted: 1 });
      expect(source.locked).toBe(false);
    });

    it("refuses a legacy block before posting a job when the aggregate ledger is full", async () => {
      const workers = endpoints();
      const source = new Blob([Uint8Array.of(2, 33, 76, 24, 2, 0, 0, 0, 16, 97)]).stream();
      const ledger = createFormatLedger({ maxDecodedBytes: 0 });
      const decoder = createParallelLegacyLz4Decoder(source, { ...workers, transport, ledger });
      await expect(new Response(decoder.stream).arrayBuffer()).rejects.toThrow("limit");
      await expect(decoder.finished).rejects.toThrow("limit");
      expect(workers.counts()).toEqual({ opened: 0, posted: 0, retired: 0 });
      expect(source.locked).toBe(false);
    });

    it("can emit the first block while the source waits for its consumer before supplying the second", {
      timeout: 3000,
    }, async () => {
      const workers = endpoints();
      let release!: () => void;
      const ready = new Promise<void>((resolve) => release = resolve);
      let first = true;
      const source = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (first) {
            first = false;
            controller.enqueue(wire.subarray(0, firstEnd));
            return;
          }
          await ready;
          controller.enqueue(wire.subarray(firstEnd));
          controller.close();
        },
      }, { highWaterMark: 0 });
      const decoder = createParallelLz4Decoder(source, { ...workers, transport, maxBlocks: 3 });
      const reader = decoder.stream.getReader();
      try {
        const part = await reader.read();
        expect(part.value?.length).toBe(65536);
        expect(new TextDecoder().decode(part.value?.subarray(0, 10))).toBe("firstblock");
        expect(workers.counts()).toEqual({ opened: 1, retired: 0, posted: 1 });
        release();
        while (!(await reader.read()).done) {
          // Drain the remaining blocks and verify the footer.
        }
        expect(await decoder.finished).toMatchObject({ blocks: 3, verifiedBlocks: 3, integrity: "checksum-verified" });
        expect(workers.counts()).toEqual({ opened: 2, retired: 2, posted: 3 });
      } finally {
        release();
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      expect(source.locked).toBe(false);
    });

    it("publishes the ordered prefix and sends no Worker job for a block refused by the ledger", async () => {
      const workers = endpoints();
      const ledger = createFormatLedger({ maxDecodedBytes: 65536 });
      const source = new Blob([wire]).stream();
      const decoder = createParallelLz4Decoder(source, { ...workers, transport, ledger });
      const reader = decoder.stream.getReader();
      try {
        expect((await reader.read()).value?.length).toBe(65536);
        await expect(reader.read()).rejects.toMatchObject({ code: "budget-exceeded" });
        await expect(decoder.finished).rejects.toMatchObject({ code: "budget-exceeded" });
      } finally {
        reader.releaseLock();
      }
      expect(workers.counts()).toEqual({ opened: 1, retired: 1, posted: 1 });
      expect(ledger.inspect()).toMatchObject({ decodedBytes: 65536, outputBytes: 65536 });
      expect(source.locked).toBe(false);
    });

    it("releases all pending endpoints after a timeout and closes the source", async () => {
      const workers = endpoints("silent");
      const source = new Blob([wire]).stream();
      const decoder = createParallelLz4Decoder(source, { ...workers, transport, replyTimeoutMs: 100 });
      const reader = decoder.stream.getReader();
      try {
        const label = transport === "shared" ? "shared LZ4 block" : "LZ4 block";
        const message = `The ${label} Worker did not reply in time.`;
        await expect(reader.read()).rejects.toThrow(message);
        await expect(decoder.finished).rejects.toThrow(message);
      } finally {
        reader.releaseLock();
      }
      expect(workers.counts()).toEqual({ opened: 2, retired: 2, posted: 2 });
      expect(source.locked).toBe(false);
    });

    it("reuses its worker ring across members with larger block declarations", async () => {
      const workers = endpoints();
      const large = linked.frames.block7;
      const source = new Blob([wire, wire, decodeBase64(large.archive)]).stream();
      const decoder = createParallelLz4SequenceDecoder(source, { ...workers, transport });
      const actual = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
      for (const start of [0, fixture.decoded]) {
        const digest = new Uint8Array(
          await crypto.subtle.digest("SHA-256", actual.subarray(start, start + fixture.decoded)),
        );
        expect(Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")).toBe(fixture.sha256);
      }
      expectBytes(actual.subarray(2 * fixture.decoded), decodeBase64(large.body), "large final member");
      expect(await decoder.finished).toMatchObject({ frames: 3, verifiedFrames: 3, blocks: 7, verifiedBlocks: 7 });
      expect(workers.counts()).toEqual({ opened: 2, retired: 2, posted: 7 });
      expect(source.locked).toBe(false);
    });

    it("keeps linked frames sequential and opens no Workers", async () => {
      const workers = endpoints();
      const frame = linked.frames.dependent;
      const input = decodeBase64(frame.archive);
      const decoder = createParallelLz4Decoder(new Blob([input]).stream(), {
        ...workers,
        transport,
        maxInputChunkBytes: input.length,
      });
      expect(new Uint8Array(await new Response(decoder.stream).arrayBuffer())).toEqual(decodeBase64(frame.body));
      expect(await decoder.finished).toMatchObject({ integrity: "checksum-verified" });
      expect(workers.counts()).toEqual({ opened: 0, retired: 0, posted: 0 });
    });
  });
}

it("rejects a shared completion message that did not publish output", async () => {
  const workers = endpoints("early-reply");
  const source = new Blob([wire]).stream();
  const decoder = createParallelLz4Decoder(source, { ...workers, transport: "shared" });
  const reader = decoder.stream.getReader();
  try {
    await expect(reader.read()).rejects.toThrow("Invalid shared LZ4 block Worker reply.");
    await expect(decoder.finished).rejects.toThrow("Invalid shared LZ4 block Worker reply.");
  } finally {
    reader.releaseLock();
  }
  const { opened, retired } = workers.counts();
  expect(opened).toBeGreaterThan(0);
  expect(retired).toBe(opened);
  expect(source.locked).toBe(false);
});

it("retires a shared slot when its Worker factory aborts before publication", async () => {
  const workers = endpoints();
  const source = new Blob([wire]).stream();
  const abort = new AbortController();
  const decoder = createParallelLz4Decoder(source, {
    transport: "shared",
    signal: abort.signal,
    createWorker() {
      const worker = workers.createWorker();
      abort.abort(new Error("Stopped during Worker creation."));
      return worker;
    },
  });
  const reader = decoder.stream.getReader();
  try {
    await expect(reader.read()).rejects.toThrow("Stopped during Worker creation.");
    await expect(decoder.finished).rejects.toThrow("Stopped during Worker creation.");
  } finally {
    reader.releaseLock();
  }
  expect(workers.counts()).toEqual({ opened: 1, retired: 1, posted: 0 });
  expect(source.locked).toBe(false);
});
