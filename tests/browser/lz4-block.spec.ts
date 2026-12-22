import { expect, test } from "@playwright/test";

const deliveries = [
  ["portable", "typescript"],
  ...["scalar", "simd"].flatMap((variant) => ["raw", "inline", "gzip"].map((delivery) => [variant, delivery])),
];
const cases = (["transfer", "shared"] as const).flatMap((transport) =>
  deliveries.map(([variant, delivery]) => ({ transport, variant, delivery }))
);

for (const { transport, variant, delivery } of cases) {
  test(`parallel LZ4 preserves frame order with ${variant} ${delivery} ${transport} Workers`, async ({ page }) => {
    await page.goto(
      transport === "shared" ? "/tests/browser/fixtures/xz.html" : "/tests/browser/fixtures/index.html",
    );
    const result = await page.evaluate(async ({ variant, delivery, transport }) => {
      const { createParallelLz4Decoder } = await import(
        "/src/codec/lz4/mod.ts" as string
      ) as typeof import("../../src/codec/lz4/mod.ts");
      const response = await fetch("/tests/fixtures/lz4/parallel.json");
      if (!response.ok) throw new Error("Missing independent LZ4 fixture.");
      const fixture = await response.json() as typeof import("../fixtures/lz4/parallel.json");
      const wire = Uint8Array.from(atob(fixture.wire), (byte) => byte.charCodeAt(0));
      let opened = 0;
      let retired = 0;
      let detached = 0;
      let reused = 0;
      const buffers = new Set<SharedArrayBuffer>();
      const order: number[] = [];
      let delayed: (() => void) | undefined;
      let laterReady = false;
      const source = new Blob([wire]).stream();
      const decoded = createParallelLz4Decoder(source, {
        transport,
        outputChunkBytes: 1871,
        replyTimeoutMs: 8000,
        createWorker() {
          opened++;
          let span: SharedArrayBuffer | undefined;
          const worker = new Worker(
            `/tests/browser/fixtures/lz4-block.worker.ts?variant=${variant}&delivery=${delivery}`,
            { type: "module" },
          );
          const listeners = new Map<EventListener, EventListener>();
          return {
            postMessage(message: unknown, options?: Transferable[] | StructuredSerializeOptions) {
              const transfer = Array.isArray(options) ? options : options?.transfer;
              const job = message as { bytes?: Uint8Array; buffer?: SharedArrayBuffer };
              if (transport === "shared") {
                if (!(job.buffer instanceof SharedArrayBuffer) || transfer?.length) {
                  throw new Error("Shared blocks must preserve their ordinary shared backing.");
                }
                buffers.add(job.buffer);
                if (span === job.buffer) reused++;
                span = job.buffer;
              }
              worker.postMessage(message, transfer ?? []);
              if (job.bytes?.buffer.byteLength === 0) detached++;
            },
            addEventListener(name: string, listener: EventListener) {
              if (name !== "message") {
                worker.addEventListener(name, listener);
                return;
              }
              const receive = (event: Event) => {
                const { sequence } = (event as MessageEvent<{ sequence: number }>).data;
                const release = () => {
                  order.push(sequence);
                  listener(event);
                };
                if (sequence === 0 && !laterReady) {
                  delayed = release;
                  return;
                }
                release();
                if (sequence === 1) {
                  laterReady = true;
                  delayed?.();
                  delayed = undefined;
                }
              };
              listeners.set(listener, receive);
              worker.addEventListener(name, receive);
            },
            removeEventListener(name: string, listener: EventListener) {
              worker.removeEventListener(name, listeners.get(listener) ?? listener);
              listeners.delete(listener);
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      });
      const lazy = opened === 0 && !source.locked;
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let owned = true;
      for await (const part of decoded.stream) {
        owned &&= part.buffer instanceof ArrayBuffer;
        chunks.push(part as Uint8Array<ArrayBuffer>);
      }
      // Retain all chunks through lane reuse and check the full output after EOF.
      const bytes = await new Blob(chunks).arrayBuffer();
      const { integrity, blocks, verifiedBlocks, work } = await decoded.finished;
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      return {
        opened,
        retired,
        detached,
        reused,
        sharedBuffers: buffers.size,
        owned,
        order,
        lazy,
        unlocked: !source.locked,
        originalOwned: wire.byteLength > 0,
        verified: fixture.decoded === bytes.byteLength && fixture.sha256 === hash,
        integrity,
        blocks,
        verifiedBlocks,
        decodedBytes: work.decodedBytes,
        outputBytes: work.outputBytes,
        expected: fixture.decoded,
      };
    }, { variant, delivery, transport });
    expect(result).toEqual({
      opened: 2,
      retired: 2,
      detached: transport === "shared" ? 0 : 3,
      sharedBuffers: transport === "shared" ? 2 : 0,
      reused: transport === "shared" ? 1 : 0,
      owned: true,
      order: [1, 0, 2],
      lazy: true,
      unlocked: true,
      originalOwned: true,
      verified: true,
      integrity: "checksum-verified",
      blocks: 3,
      verifiedBlocks: 3,
      decodedBytes: result.expected,
      outputBytes: result.expected,
      expected: result.expected,
    });
  });
}

test("shared LZ4 reports missing isolation before acquiring a Worker", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { createParallelLz4Decoder } = await import(
      "/src/codec/lz4/mod.ts" as string
    ) as typeof import("../../src/codec/lz4/mod.ts");
    const response = await fetch("/tests/fixtures/lz4/parallel.json");
    if (!response.ok) throw new Error("Missing independent LZ4 fixture.");
    const { wire } = await response.json() as typeof import("../fixtures/lz4/parallel.json");
    const source = new Blob([Uint8Array.from(atob(wire), (byte) => byte.charCodeAt(0))]).stream();
    let opened = 0;
    const decoder = createParallelLz4Decoder(source, {
      transport: "shared",
      createWorker() {
        opened++;
        throw new Error("Unexpected Worker acquisition.");
      },
    });
    const reader = decoder.stream.getReader();
    const [read, finish] = await Promise.allSettled([reader.read(), decoder.finished]);
    reader.releaseLock();
    return {
      read: read.status === "rejected" ? read.reason.message : "unexpected-ok",
      finish: finish.status === "rejected" ? finish.reason.message : "unexpected-ok",
      opened,
      unlocked: !source.locked,
    };
  });
  const message = "Shared LZ4 blocks require SharedArrayBuffer and an isolated browser context.";
  expect(result).toEqual({ read: message, finish: message, opened: 0, unlocked: true });
});

for (const { transport, variant, delivery } of cases) {
  test(`LZ4 sequences reuse ${variant} ${delivery} ${transport} Workers across different member sizes`, async ({ page }) => {
    await page.goto(
      transport === "shared" ? "/tests/browser/fixtures/xz.html" : "/tests/browser/fixtures/index.html",
    );
    const result = await page.evaluate(async ({ transport, variant, delivery }) => {
      const { createParallelLz4SequenceDecoder } = await import(
        "/src/codec/lz4/mod.ts" as string
      ) as typeof import("../../src/codec/lz4/mod.ts");
      const [small, fixtures] = await Promise.all([
        fetch("/tests/fixtures/lz4/parallel.json").then((response) =>
          response.json() as Promise<typeof import("../fixtures/lz4/parallel.json")>
        ),
        fetch("/tests/fixtures/lz4/independent.json").then((response) =>
          response.json() as Promise<typeof import("../fixtures/lz4/independent.json")>
        ),
      ]);
      const bytes = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0));
      const large = fixtures.frames.block7;
      const wire = bytes(small.wire);
      // Zero-byte skippable member with the last of the sixteen assigned magics.
      const skip = Uint8Array.of(0x5f, 0x2a, 0x4d, 0x18, 0, 0, 0, 0);
      const input = new Blob([wire, wire, skip, bytes(large.archive)]).stream();
      const workers: Worker[] = [];
      const decoder = createParallelLz4SequenceDecoder(input, {
        transport,
        maxFrames: 4,
        createWorker() {
          const worker = new Worker(
            `/tests/browser/fixtures/lz4-block.worker.ts?variant=${variant}&delivery=${delivery}`,
            { type: "module" },
          );
          workers.push(worker);
          return worker;
        },
      });
      const out = new Uint8Array(await new Response(decoder.stream).arrayBuffer());
      const expected = bytes(large.body);
      const tail = out.subarray(2 * small.decoded);
      const hashes = await Promise.all([0, small.decoded].map(async (at) => {
        const hash = await crypto.subtle.digest("SHA-256", out.subarray(at, at + small.decoded));
        return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
      }));
      return {
        receipt: await decoder.finished,
        matches: hashes.every((hash) => hash === small.sha256) &&
          tail.length === expected.length && tail.every((byte, index) => byte === expected[index]),
        unlocked: !input.locked,
        workers: workers.length,
      };
    }, { transport, variant, delivery });
    expect(result).toMatchObject({
      receipt: { status: "complete", frames: 3, verifiedFrames: 3, skippedFrames: 1, blocks: 7, verifiedBlocks: 7 },
      matches: true,
      unlocked: true,
      workers: 2,
    });
  });
}
