import { expect, test } from "@playwright/test";

const transports = ["transfer", "shared"] as const;
const variants = ["scalar", "simd"] as const;
const deliveries = ["raw", "inline", "gzip"] as const;
const baseProfiles = [
  ...transports.map((transport) => ({
    backend: "portable" as const,
    transport,
    variant: "scalar" as const,
    delivery: "raw" as const,
  })),
  ...variants.flatMap((variant) =>
    deliveries.flatMap((delivery) => [
      ...transports.map((transport) => ({ backend: "wasm" as const, transport, variant, delivery })),
      { backend: "shared-wasm" as const, transport: "shared" as const, variant, delivery },
    ])
  ),
];

const profiles = [
  ...baseProfiles.map((profile) => ({ ...profile, workers: 2, strategy: "fast" as const })),
  {
    backend: "shared-wasm" as const,
    transport: "shared" as const,
    variant: "simd" as const,
    delivery: "gzip" as const,
    strategy: "stored" as const,
    workers: 4,
  },
];

for (const profile of profiles) {
  test(`Snappy writer Worker orders ${profile.backend} ${profile.variant} ${profile.delivery} ${profile.transport} ${profile.workers} ${profile.strategy}`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const result = await page.evaluate(async ({ backend, transport, variant, delivery, workers, strategy }) => {
      const { writeSnappy, writeSnappyWorkers } = await import(
        "/src/archive/snappy.ts" as string
      ) as typeof import("../../src/archive/snappy.ts");
      const { compileSharedWasm, compileEmbeddedSharedWasm, writeSharedSnappy } = await import(
        "/src/native/shared.ts" as string
      ) as typeof import("../../src/native/shared.ts");
      const original = new Uint8Array(workers * 65536 + 9);
      original.fill(97, 0, 65536);
      let noise = 1029;
      for (let index = 65536; index < workers * 65536; index++) {
        noise ^= noise << 13;
        noise ^= noise >>> 17;
        noise ^= noise << 5;
        original[index] = noise & 255;
      }
      original.set(new TextEncoder().encode("123456789"), workers * 65536);
      // A source that reuses one borrowed range exposes copies taken after the next read starts.
      const scratch = new Uint8Array(65536);
      const source = {
        size: original.length,
        stability: "caller" as const,
        async read(offset: number, length: number) {
          scratch.set(original.subarray(offset, offset + length));
          return scratch.subarray(0, length);
        },
      };
      const expected = await Array.fromAsync(writeSnappy(source, { strategy }));
      const release = Promise.withResolvers<void>();
      const replies: number[] = [];
      const observedStorage: boolean[] = [];
      const spans: { memory: WebAssembly.Memory; input: number; output: number }[] = [];
      let opened = 0, retired = 0;
      const options = {
        workers,
        strategy,
        createWorker() {
          const slot = opened++;
          const name = backend === "shared-wasm"
            ? "shared-snappy-write.worker.ts"
            : `snappy-write.worker.ts?variant=${variant}&delivery=${delivery}`;
          const worker = new Worker(`/tests/browser/fixtures/${name}`, { type: "module" });
          worker.addEventListener("message", () => {
            replies.push(slot);
            if (slot === 1) release.resolve();
          });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(job: unknown, options?: StructuredSerializeOptions | Transferable[]) {
              const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
              const data = job as {
                lane?: typeof spans[number];
                input?: Uint8Array;
                index?: number;
                sequence?: number;
              };
              const send = () => {
                const input = data.input?.buffer;
                if (data.lane) spans.push(data.lane);
                worker.postMessage(job, transfer);
                if (input) {
                  observedStorage.push(
                    transport === "shared"
                      ? input instanceof SharedArrayBuffer && transfer.length === 0
                      : input instanceof ArrayBuffer && input.byteLength === 0 && transfer.length === 1,
                  );
                }
              };
              if (slot === 0 && (data.index ?? data.sequence) === 0) void release.promise.then(send);
              else send();
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      };
      const module = backend === "shared-wasm"
        ? delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/opfs${variant === "simd" ? "-simd" : ""}.wasm`))
          : await compileEmbeddedSharedWasm(variant, delivery)
        : undefined;
      const stream = backend === "shared-wasm"
        ? writeSharedSnappy(source, { ...options, module: module! })
        : writeSnappyWorkers(source, { ...options, backend, transport });
      const packets = await Array.fromAsync(stream);
      return {
        opened,
        retired,
        laterReplyFirst: (replies[0] ?? 0) > 0,
        match: packets.length === expected.length && packets.every((packet, index) => {
          const wanted = expected[index]!;
          return packet.length === wanted.length && packet.every((byte, offset) => byte === wanted[offset]);
        }),
        owned: packets.every((packet) => packet.buffer instanceof ArrayBuffer),
        validTransport: backend === "shared-wasm"
          ? spans.length === workers && spans.every((lane) => lane.memory === spans[0]!.memory) &&
            spans[0]?.memory.buffer instanceof SharedArrayBuffer &&
            new Set(spans.flatMap(({ input, output }) => [input, output])).size === 2 * workers
          : observedStorage.length === workers + 1 && observedStorage.every(Boolean),
        sourceRetained: scratch.buffer.byteLength === 65536,
      };
    }, profile);
    expect(result).toEqual({
      opened: profile.workers,
      retired: profile.workers,
      laterReplyFirst: true,
      match: true,
      owned: true,
      validTransport: true,
      sourceRetained: true,
    });
  });
}

for (const transport of ["transfer", "shared", "shared-wasm"] as const) {
  test(`Snappy writer retires ${transport} before late source completion and preserves ordered failures`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const result = await page.evaluate(async (transport) => {
      const { writeSnappyWorkers } = await import(
        "/src/archive/snappy.ts" as string
      ) as typeof import("../../src/archive/snappy.ts");
      const { compileEmbeddedSharedWasm, writeSharedSnappy } = await import(
        "/src/native/shared.ts" as string
      ) as typeof import("../../src/native/shared.ts");
      const { createByteSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const module = transport === "shared-wasm" ? await compileEmbeddedSharedWasm() : undefined;
      const source = createByteSource(new Uint8Array(65537).fill(97));
      let opened = 0, retired = 0;
      let hold: (() => void) | undefined;
      const createWorker = () => {
        opened++;
        const worker = new Worker(
          transport === "shared-wasm"
            ? "/tests/browser/fixtures/shared-snappy-write.worker.ts"
            : "/tests/browser/fixtures/snappy-write.worker.ts",
          { type: "module" },
        );
        return {
          addEventListener: worker.addEventListener.bind(worker),
          removeEventListener: worker.removeEventListener.bind(worker),
          postMessage(job: unknown, options?: StructuredSerializeOptions | Transferable[]) {
            const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
            if (hold) hold();
            else worker.postMessage(job, transfer);
          },
          terminate() {
            retired++;
            worker.terminate();
          },
        };
      };
      const open = (
        source: import("../../src/source.ts").ByteSource,
        options: { signal?: AbortSignal; maxOutputBytes?: number; replyTimeoutMs?: number; workers?: number } = {},
      ) =>
        transport === "shared-wasm"
          ? writeSharedSnappy(source, { module: module!, createWorker, workers: 2, ...options })
          : writeSnappyWorkers(source, { transport, createWorker, workers: 2, ...options });

      const borrowed = Promise.withResolvers<AbortSignal | undefined>();
      const late = Promise.withResolvers<Uint8Array>();
      const early = open({
        ...source,
        read(offset, length, options) {
          if (offset === 0) return source.read(offset, length, options);
          borrowed.resolve(options?.signal);
          return late.promise;
        },
      });
      const identifier = (await early.next()).value?.[0];
      const first = (await early.next()).value?.[0];
      const signal = await borrowed.promise;
      await early.return(undefined);
      const earlyRetired = opened === retired && signal?.aborted === true;
      const previousOpened = opened;
      late.resolve(Uint8Array.of(97));
      await Promise.resolve();
      const noLateWorker = previousOpened === opened;

      const fail = new Error("second source extent failed");
      const broken = open({
        ...source,
        read(offset, length, options) {
          if (offset === 0) return source.read(offset, length, options);
          return Promise.reject(fail);
        },
      });
      await broken.next();
      const beforeFailure = (await broken.next()).value?.[0];
      const orderedFailure = await broken.next().then(() => false, (error) => error === fail);

      const posted = Promise.withResolvers<void>();
      hold = posted.resolve;
      const abort = new AbortController();
      const reason = new Error("cancel writer");
      const aborted = open(source, { signal: abort.signal, workers: 1 });
      await aborted.next();
      const waiting = aborted.next().then(() => false, (error) => error === reason);
      await posted.promise;
      abort.abort(reason);
      const cancelled = await waiting;
      const abortRetired = opened === retired;

      const timed = open(source, { replyTimeoutMs: 30, workers: 1 });
      await timed.next();
      const timeout = await timed.next().then(
        () => false,
        (error) => error instanceof Error && error.message.includes("time"),
      );
      hold = undefined;
      const budgeted = open(source, { maxOutputBytes: 10, workers: 1 });
      await budgeted.next();
      const budget = await budgeted.next().then(
        () => false,
        (error) => (error as { code?: string }).code === "budget-exceeded",
      );

      return {
        identifier,
        first,
        earlyRetired,
        noLateWorker,
        beforeFailure,
        orderedFailure,
        cancelled,
        abortRetired,
        timeout,
        budget,
        allRetired: opened === retired,
      };
    }, transport);
    expect(result).toEqual({
      identifier: 255,
      first: 0,
      earlyRetired: true,
      noLateWorker: true,
      beforeFailure: 0,
      orderedFailure: true,
      cancelled: true,
      abortRetired: true,
      timeout: true,
      budget: true,
      allRetired: true,
    });
  });
}
