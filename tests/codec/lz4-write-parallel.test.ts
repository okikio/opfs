import { describe, it } from "node:test";
import { expect } from "@std/expect";
import {
  createFormatLedger,
  createLz4Encoder,
  createParallelLegacyLz4Encoder,
  createParallelLz4Encoder,
  serveLz4EncodeWorker,
} from "#src/codec/lz4/mod.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import type { WasmNative } from "#src/native/wasm.ts";
import { expectBytes } from "#tests/harness/bytes.ts";

const first = new Uint8Array(65536).fill(35);
const second = new Uint8Array(65536);
let state = 0x9fb8a4c3;
for (let i = 0; i < second.length; i++) {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  second[i] = state;
}
const tail = Uint8Array.of(1, 2, 3);
const contentSize = first.length + second.length + tail.length;
function source() {
  const chunks = [first, second, tail][Symbol.iterator]();
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const next = chunks.next();
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
  }, { highWaterMark: 0 });
}

function endpoints(mode: "encode" | "silent" | "invalid" = "encode") {
  const firstRequest = Promise.withResolvers<void>();
  let retired = 0;
  let sent = 0;
  let detached = 0;
  const createWorker = () => {
    const { port1, port2 } = new MessageChannel();
    const stop = mode === "encode" ? serveLz4EncodeWorker(port2) : undefined;
    if (mode === "invalid") {
      port2.onmessage = ({ data }) => port2.postMessage({ sequence: data.sequence, written: 1 });
    }
    port1.start();
    port2.start();
    return {
      addEventListener: port1.addEventListener.bind(port1),
      removeEventListener: port1.removeEventListener.bind(port1),
      postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
        sent++;
        firstRequest.resolve();
        const transfer = Array.isArray(options) ? options : options?.transfer;
        port1.postMessage(message, transfer ?? []);
        if ((message as { bytes?: Uint8Array }).bytes?.buffer.byteLength === 0) detached++;
      },
      terminate() {
        retired++;
        stop?.();
        port1.close();
        port2.close();
      },
    };
  };
  return { createWorker, firstRequest: firstRequest.promise, counts: () => ({ retired, sent, detached }) };
}

for (const transport of ["transfer", "shared"] as const) {
  const transferred = transport === "transfer" ? 1 : 0;
  describe(`parallel LZ4 frame writing with ${transport}`, () => {
    it("cancels a pending legacy block and retires the Worker before completion", async () => {
      const workers = endpoints("silent");
      const input = source();
      const writer = createParallelLegacyLz4Encoder(input, { ...workers, transport });
      const reader = writer.stream.getReader();
      try {
        expect((await reader.read()).value).toEqual(Uint8Array.of(2, 33, 76, 24));
        const pending = reader.read();
        await workers.firstRequest;
        await reader.cancel();
        expect((await pending).done).toBe(true);
        expect(await writer.finished).toMatchObject({ status: "cancelled", compressedBlocks: 0, storedBlocks: 0 });
      } finally {
        reader.releaseLock();
      }
      expect(workers.counts()).toEqual({ retired: 1, sent: 1, detached: transferred });
      expect(input.locked).toBe(false);
    });

    it("writes the same compressed and stored blocks while keeping producer bytes owned", async () => {
      const workers = endpoints();
      const input = source();
      const writer = createParallelLz4Encoder(input, { ...workers, contentSize, transport, outputChunkBytes: 197 });
      const local = createLz4Encoder(source(), { contentSize });
      expect(workers.counts().sent).toBe(0);
      expect(input.locked).toBe(false);
      const expected = new Uint8Array(await new Response(local.stream).arrayBuffer());
      expectBytes(new Uint8Array(await new Response(writer.stream).arrayBuffer()), expected);
      expect(await writer.finished).toEqual(await local.finished);
      expect(await writer.finished).toMatchObject({ compressedBlocks: 1, storedBlocks: 2 });
      expect(workers.counts()).toEqual({ sent: 2, retired: 2, detached: 2 * transferred });
      expect(input.locked).toBe(false);
    });

    it("emits a first block while its producer waits for the consumer", { timeout: 3000 }, async () => {
      const workers = endpoints();
      const gate = Promise.withResolvers<void>();
      let step = 0;
      const input = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (step++ === 0) return controller.enqueue(first);
          await gate.promise;
          controller.enqueue(second);
          controller.close();
        },
      }, { highWaterMark: 0 });
      const writer = createParallelLz4Encoder(input, { ...workers, transport });
      const reader = writer.stream.getReader();
      try {
        expect((await reader.read()).value?.length).toBe(7);
        expect((await reader.read()).value?.length).toBeGreaterThan(7);
        expect(workers.counts()).toEqual({ sent: 1, retired: 0, detached: transferred });
        gate.resolve();
        while (!(await reader.read()).done) {
          // Drain the second block and frame footer.
        }
        expect(await writer.finished).toMatchObject({ status: "complete", compressedBlocks: 1, storedBlocks: 1 });
      } finally {
        gate.resolve();
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      expect(input.locked).toBe(false);
    });

    it("publishes only the admitted prefix when a ledger refuses the next block", async () => {
      const workers = endpoints();
      const ledger = createFormatLedger({ maxDecodedBytes: first.length });
      const input = source();
      const writer = createParallelLz4Encoder(input, { ...workers, transport, ledger });
      const reader = writer.stream.getReader();
      try {
        expect((await reader.read()).value?.length).toBe(7);
        expect((await reader.read()).value?.length).toBeGreaterThan(7);
        await expect(reader.read()).rejects.toMatchObject({ code: "budget-exceeded" });
        await expect(writer.finished).rejects.toMatchObject({ code: "budget-exceeded" });
      } finally {
        reader.releaseLock();
      }
      expect(workers.counts()).toEqual({ sent: 1, retired: 1, detached: transferred });
      expect(input.locked).toBe(false);
    });

    it("cancels pending writes and releases the source and Worker before completion", async () => {
      const workers = endpoints("silent");
      const input = source();
      const writer = createParallelLz4Encoder(input, { ...workers, transport });
      const reader = writer.stream.getReader();
      try {
        await reader.read(); // Frame header.
        const pending = reader.read();
        await workers.firstRequest;
        await reader.cancel();
        expect((await pending).done).toBe(true);
        expect(await writer.finished).toMatchObject({ status: "cancelled", compressedBlocks: 0, storedBlocks: 0 });
      } finally {
        reader.releaseLock();
      }
      expect(workers.counts().retired).toBe(workers.counts().sent);
      expect(input.locked).toBe(false);
    });

    it("retires Workers after a timeout or an invalid reply", async () => {
      for (const mode of ["silent", "invalid"] as const) {
        const workers = endpoints(mode);
        const input = source();
        const writer = createParallelLz4Encoder(input, { ...workers, transport, replyTimeoutMs: 100 });
        const reader = writer.stream.getReader();
        try {
          expect((await reader.read()).value?.length).toBe(7);
          await expect(reader.read()).rejects.toThrow(mode === "silent" ? /did not reply/ : /reply buffer|incomplete/);
          await expect(writer.finished).rejects.toThrow();
        } finally {
          reader.releaseLock();
        }
        const { retired, sent } = workers.counts();
        expect(sent).toBeGreaterThan(0);
        expect(retired).toBe(sent);
        expect(input.locked).toBe(false);
      }
    });
  });
}

it("writes deliberate stored frames without acquiring Workers", async () => {
  const input = source();
  const writer = createParallelLz4Encoder(input, {
    strategy: "stored",
    createWorker() {
      throw new Error("Stored blocks need no Worker.");
    },
  });
  await new Response(writer.stream).arrayBuffer();
  expect(await writer.finished).toMatchObject({ status: "complete", compressedBlocks: 0, storedBlocks: 3 });
  expect(input.locked).toBe(false);
});

it("disposes an instance that resolves after the encode Worker service stops", { timeout: 3000 }, async () => {
  using native = await createRawEmbeddedWasmNative();
  const started = Promise.withResolvers<void>();
  const initialize = Promise.withResolvers<WasmNative>();
  const disposed = Promise.withResolvers<void>();
  const { port1, port2 } = new MessageChannel();
  const stop = serveLz4EncodeWorker(port2, () => {
    started.resolve();
    return initialize.promise;
  });
  port1.start();
  port2.start();
  try {
    const bytes = first.slice();
    port1.postMessage({ kind: "lz4-write-block", sequence: 0, inputBytes: bytes.length, bytes }, [bytes.buffer]);
    await started.promise;
    stop();
    initialize.resolve({
      ...native,
      createLz4BlockWriter() {
        throw new Error("A released service needs no match scratch.");
      },
      [Symbol.dispose]() {
        native[Symbol.dispose]();
        disposed.resolve();
      },
    });
    await disposed.promise;
    expect(() => native.createLz4BlockWriter?.()).toThrow("disposed");
  } finally {
    stop();
    port1.close();
    port2.close();
  }
});
