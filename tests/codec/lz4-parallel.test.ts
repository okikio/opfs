import { describe, it } from "node:test";
import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import { createFormatLedger, createParallelLz4Decoder, serveLz4BlockWorker } from "#src/codec/lz4/mod.ts";
import linked from "#tests/fixtures/lz4/independent.json" with { type: "json" };
import fixture from "#tests/fixtures/lz4/parallel.json" with { type: "json" };

const wire = decodeBase64(fixture.wire);
const firstEnd = fixture.blockEnds[0]!;

/** A fresh message channel exercises the real service and transfer contract without starting a test thread. */
function endpoints(serve = true) {
  let opened = 0;
  let retired = 0;
  let posted = 0;
  const createWorker = () => {
    opened++;
    const { port1, port2 } = new MessageChannel();
    if (serve) serveLz4BlockWorker(port2);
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

describe("parallel LZ4 block admission", () => {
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
    const decoder = createParallelLz4Decoder(source, { ...workers, maxBlocks: 3 });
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
    const decoder = createParallelLz4Decoder(source, { ...workers, ledger });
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
    const workers = endpoints(false);
    const source = new Blob([wire]).stream();
    const decoder = createParallelLz4Decoder(source, { ...workers, replyTimeoutMs: 100 });
    const reader = decoder.stream.getReader();
    try {
      await expect(reader.read()).rejects.toThrow("The LZ4 block Worker did not reply in time.");
      await expect(decoder.finished).rejects.toThrow("The LZ4 block Worker did not reply in time.");
    } finally {
      reader.releaseLock();
    }
    expect(workers.counts()).toEqual({ opened: 2, retired: 2, posted: 2 });
    expect(source.locked).toBe(false);
  });

  it("keeps linked frames sequential and opens no Workers", async () => {
    const workers = endpoints();
    const frame = linked.frames.dependent;
    const input = decodeBase64(frame.archive);
    const decoder = createParallelLz4Decoder(new Blob([input]).stream(), {
      ...workers,
      maxInputChunkBytes: input.length,
    });
    expect(new Uint8Array(await new Response(decoder.stream).arrayBuffer())).toEqual(decodeBase64(frame.body));
    expect(await decoder.finished).toMatchObject({ integrity: "checksum-verified" });
    expect(workers.counts()).toEqual({ opened: 0, retired: 0, posted: 0 });
  });
});
