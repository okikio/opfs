import { expect, test } from "@playwright/test";
import fixtures from "../fixtures/xar/independent.json" with { type: "json" };

const xz = fixtures.objects.find(({ compression }) => compression === "xz")!;

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    for (const transport of ["transfer", "shared"] as const) {
      test(`reads positional XAR through ${variant} ${delivery} shared Wasm over ${transport}`, async ({ page }) => {
        await page.goto("/tests/browser/fixtures/xz.html");
        const observed = await page.evaluate(async ({ variant, delivery, transport, base64 }) => {
          const { compileSharedWasm, compileEmbeddedSharedWasm, readSharedXarBatchAt } = await import(
            "/src/native/shared.ts" as string
          ) as typeof import("../../src/native/shared.ts");
          const module = delivery === "raw"
            ? await compileSharedWasm(await fetch(`/src/native/shared/opfs${variant === "simd" ? "-simd" : ""}.wasm`))
            : await compileEmbeddedSharedWasm(variant, delivery);
          const prefix = new Uint8Array(
            await (await fetch("/crates/core/tests/fixtures/xar/sparse-prefix.xar")).arrayBuffer(),
          );
          const member = prefix.length + 2 ** 32 + 123;
          const windows: [number, number][] = [];
          const completed: number[] = [];
          const replies: number[] = [];
          const first = Promise.withResolvers<void>();
          const lanes: { memory: WebAssembly.Memory; stack: number; tls: number }[] = [];
          const slots: boolean[] = [];
          let retired = 0, created = 0;
          const createWorker = () => {
            const index = created++;
            const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=shared-wasm", { type: "module" });
            worker.addEventListener("message", ({ data }) => {
              if (data?.kind !== "xar-positional-batch" || !("selections" in data)) return;
              replies.push(index);
              if (index === 1) first.resolve();
            });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(value: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
                const job = value as { lane: typeof lanes[number]; shared?: SharedArrayBuffer };
                lanes.push(job.lane);
                slots.push(job.shared instanceof SharedArrayBuffer);
                worker.postMessage(value, Array.isArray(transfer) ? { transfer } : transfer);
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          };
          const bytes = await readSharedXarBatchAt({
            size: member + 65553,
            stability: "caller",
            async read(offset, length) {
              windows.push([offset, length]);
              if (offset < prefix.length) return prefix.subarray(offset, offset + length);
              if (offset === member + 8) await first.promise;
              completed.push(offset);
              return new Uint8Array(length).fill(offset === member + 8 ? 65 : 66);
            },
          }, [
            { path: "sparse", offset: 8, length: 4 },
            { path: "sparse", offset: 4, length: 1 },
          ], { module, createWorker, transport, replyTimeoutMs: 5000 });
          const singleArena = lanes.length === 2 && lanes[0]!.memory === lanes[1]!.memory &&
            lanes[0]!.memory.buffer instanceof SharedArrayBuffer;
          const distinctLanes = new Set(lanes.map(({ stack }) => stack)).size === 2 &&
            new Set(lanes.map(({ tls }) => tls)).size === 2;
          const requestedSlots = slots.slice();
          const archive = Uint8Array.from(atob(base64), (value) => value.charCodeAt(0));
          const compressed = await readSharedXarBatchAt(
            {
              size: archive.length,
              stability: "immutable",
              read: (offset, length) => Promise.resolve(archive.subarray(offset, offset + length)),
            },
            [{ path: "hello.txt", offset: 9, length: 7 }],
            { module, transport, createWorker },
          );
          const attributes = new Uint8Array(
            await (await fetch(
              "/crates/core/tests/fixtures/xar/apple-zlib-attribute.xar",
            )).arrayBuffer(),
          );
          const named = await readSharedXarBatchAt(
            {
              size: attributes.length,
              stability: "immutable",
              read: (offset, length) => Promise.resolve(attributes.subarray(offset, offset + length)),
            },
            [{ path: "member", attribute: "com.okikio.fixture", offset: 3, length: 5 }],
            {
              module,
              transport,
              createWorker,
            },
          );
          return {
            bytes: bytes.map(({ bytes }) => Array.from(bytes)),
            packed: bytes.map(({ packedBytes }) => packedBytes),
            windows,
            completed,
            replies,
            member,
            prefixLength: prefix.length,
            singleArena,
            distinctLanes,
            requestedSlots,
            retired,
            compressed: new TextDecoder().decode(compressed[0]!.bytes),
            checksum: compressed[0]!.extracted,
            attribute: new TextDecoder().decode(named[0]!.bytes),
            attributeChecksum: named[0]!.extracted,
          };
        }, { variant, delivery, transport, base64: xz.base64 });
        expect(observed.bytes).toEqual([[65, 65, 65, 65], [66]]);
        expect(observed.packed).toEqual([4, 1]);
        expect(observed.windows.slice(0, 2)).toEqual([[0, 28], [28, observed.prefixLength - 28]]);
        expect(observed.windows.slice(2).toSorted((a, b) => a[0]! - b[0]!)).toEqual([
          [observed.member + 4, 1],
          [observed.member + 8, 4],
        ]);
        expect(observed.completed).toEqual([observed.member + 4, observed.member + 8]);
        expect(observed.replies).toEqual([1, 0, 2, 3]);
        expect(observed.singleArena).toBe(true);
        expect(observed.distinctLanes).toBe(true);
        expect(observed.requestedSlots).toEqual([transport === "shared", transport === "shared"]);
        expect(observed.retired).toBe(4);
        expect(observed.compressed).toBe("XAR ora");
        expect(observed.checksum).toBe("verified");
        expect(observed.attribute).toBe("OPFS-");
        expect(observed.attributeChecksum).toBe("verified");
      });
    }
  }
}

test("shared positional XAR discards a failed arena and cancels other lanes", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const outcome = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, readSharedXarBatchAt } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm("simd");
    const prefix = new Uint8Array(
      await (await fetch("/crates/core/tests/fixtures/xar/sparse-prefix.xar")).arrayBuffer(),
    );
    const member = prefix.length + 2 ** 32 + 123;
    const memory: WebAssembly.Memory[] = [];
    let retired = 0, cancelled = false;
    const reason = { state: "source disconnected" };
    const firstStarted = Promise.withResolvers<void>();
    const createWorker = () => {
      const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=shared-wasm", { type: "module" });
      return {
        addEventListener: worker.addEventListener.bind(worker),
        removeEventListener: worker.removeEventListener.bind(worker),
        postMessage(value: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
          memory.push((value as { lane: { memory: WebAssembly.Memory } }).lane.memory);
          worker.postMessage(value, Array.isArray(transfer) ? { transfer } : transfer);
        },
        terminate() {
          retired++;
          worker.terminate();
        },
      };
    };
    const source = {
      size: member + 65553,
      stability: "caller" as const,
      read(offset: number, length: number) {
        if (offset < prefix.length) return Promise.resolve(prefix.subarray(offset, offset + length));
        return Promise.resolve(new Uint8Array(length).fill(65));
      },
    };
    const first = { path: "sparse", offset: 8, length: 4 };
    const failed = await readSharedXarBatchAt(
      {
        ...source,
        async read(offset, length, { signal } = {}) {
          if (offset === member + 8) {
            firstStarted.resolve();
            return await new Promise<Uint8Array>((_resolve, reject) => {
              signal?.addEventListener("abort", () => {
                cancelled = signal.reason === reason;
                reject(signal.reason);
              }, { once: true });
            });
          }
          if (offset === member + 65536) {
            await firstStarted.promise;
            throw reason;
          }
          return await source.read(offset, length);
        },
      },
      [first, { path: "sparse", offset: 0, length: 65553 }],
      {
        module,
        createWorker,
        transport: "shared",
        replyTimeoutMs: 5000,
      },
    ).then(() => false, (error: unknown) => error === reason);
    const owned = await readSharedXarBatchAt(source, [first], { module, createWorker });
    return {
      failed,
      cancelled,
      retired,
      fresh: memory.length === 3 && memory[0] === memory[1] && memory[0] !== memory[2],
      retry: Array.from(owned[0]!.bytes),
    };
  });
  expect(outcome).toEqual({ failed: true, cancelled: true, retired: 3, fresh: true, retry: [65, 65, 65, 65] });
});

test("shared positional XAR preserves owned results after the arena grows", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, readSharedXarBatchAt } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm("scalar");
    const span = 4 * 1024 * 1024;
    const width = 4 * span;
    const toc = new TextEncoder().encode(
      `<xar><toc><file id="1"><name>large</name><type>file</type><data><offset>0</offset><length>${width}</length><size>${width}</size></data></file></toc></xar>`,
    );
    const packed = new Uint8Array(
      await new Response(
        new Blob([toc])
          .stream().pipeThrough(new CompressionStream("deflate")),
      ).arrayBuffer(),
    );
    const prefix = new Uint8Array(28 + packed.length);
    const framing = new DataView(prefix.buffer);
    framing.setUint32(0, 0x78617221);
    framing.setUint16(4, 28);
    framing.setUint16(6, 1);
    framing.setBigUint64(8, BigInt(packed.length));
    framing.setBigUint64(16, BigInt(toc.length));
    prefix.set(packed, 28);
    let memory: WebAssembly.Memory | undefined, before = 0, retired = 0;
    const selections = await readSharedXarBatchAt(
      {
        size: prefix.length + width,
        stability: "caller",
        read(offset, length) {
          if (offset < prefix.length) return Promise.resolve(prefix.subarray(offset, offset + length));
          return Promise.resolve(new Uint8Array(length).fill(65 + Math.floor((offset - prefix.length) / span)));
        },
      },
      Array.from({ length: 4 }, (_, at) => ({ path: "large", offset: at * span, length: span })),
      {
        module,
        transport: "shared",
        replyTimeoutMs: 15000,
        createWorker() {
          const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=shared-wasm", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage(value: unknown, transfer?: Transferable[] | StructuredSerializeOptions) {
              if (!memory) {
                memory = (value as { lane: { memory: WebAssembly.Memory } }).lane.memory;
                before = memory.buffer.byteLength;
              }
              worker.postMessage(value, Array.isArray(transfer) ? { transfer } : transfer);
            },
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      },
    );
    return {
      grew: memory!.buffer.byteLength > before,
      previews: selections.map(({ bytes }, at) => bytes.length === span && bytes.every((byte) => byte === 65 + at)),
      owned: new Set(selections.map(({ bytes }) => bytes.buffer)).size === 4,
      retired,
    };
  });
  expect(result).toEqual({ grew: true, previews: [true, true, true, true], owned: true, retired: 4 });
});

test("keeps XAR attribute bytes distinct through portable, private and shared Worker batches", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async () => {
    const { readXarBatchWorker, readXarWorker } = await import(
      "/src/archive/xar/mod.ts" as string
    ) as typeof import("../../src/archive/xar/mod.ts");
    const { compileEmbeddedSharedWasm, readSharedXar, readSharedXarBatchAt } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const bytes = new Uint8Array(
      await (await fetch("/crates/core/tests/fixtures/xar/apple-zlib-attribute.xar")).arrayBuffer(),
    );
    const source = {
      size: bytes.length,
      stability: "immutable" as const,
      read: (offset: number, length: number) => Promise.resolve(bytes.subarray(offset, offset + length)),
    };
    const items = [
      { path: "member", attribute: "com.okikio.fixture", offset: 3, length: 5 },
      { path: "member", offset: 0, length: 5 },
    ];
    const decoded = [];
    const module = await compileEmbeddedSharedWasm("simd", "gzip");
    for (const backend of ["portable-batch", "wasm-batch", "shared-wasm"]) {
      for (const transport of ["transfer", "shared"] as const) {
        const options = {
          transport,
          createWorker: () =>
            new Worker(`/tests/browser/fixtures/xar.worker.ts?backend=${backend}&delivery=gzip`, { type: "module" }),
        };
        const selections = backend === "shared-wasm"
          ? await readSharedXarBatchAt(source, items, { ...options, module })
          : await readXarBatchWorker(source, items, options);
        decoded.push(selections.map(({ bytes, archived }) => [new TextDecoder().decode(bytes), archived]));
      }
    }
    const buffered = [];
    for (const backend of ["portable", "wasm", "shared-wasm"]) {
      const options = {
        module,
        attribute: "com.okikio.fixture",
        createWorker: () =>
          new Worker(`/tests/browser/fixtures/xar.worker.ts?backend=${backend}&delivery=gzip`, { type: "module" }),
      };
      const item = backend === "shared-wasm"
        ? await readSharedXar(bytes, "member", 3, 5, options)
        : await readXarWorker(bytes, "member", 3, 5, options);
      buffered.push([new TextDecoder().decode(item.bytes), item.extracted]);
    }
    return { decoded, buffered };
  });
  expect(results.decoded).toEqual(Array.from({ length: 6 }, () => [["OPFS-", "verified"], ["the f", "verified"]]));
  expect(results.buffered).toEqual(Array.from({ length: 3 }, () => ["OPFS-", "verified"]));
});

for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) {
    test(`reads XAR hardlink aliases using ${variant} ${delivery} Worker batches`, async ({ page }) => {
      await page.goto("/tests/browser/fixtures/xz.html");
      const previews = await page.evaluate(async ({ variant, delivery }) => {
        const { readXarBatchWorker } = await import(
          "/src/archive/xar/mod.ts" as string
        ) as typeof import("../../src/archive/xar/mod.ts");
        const { compileSharedWasm, compileEmbeddedSharedWasm, readSharedXarBatchAt } = await import(
          "/src/native/shared.ts" as string
        ) as typeof import("../../src/native/shared.ts");
        const module = delivery === "raw"
          ? await compileSharedWasm(await fetch(`/src/native/shared/opfs${variant === "simd" ? "-simd" : ""}.wasm`))
          : await compileEmbeddedSharedWasm(variant, delivery);
        const bytes = new Uint8Array(
          await (await fetch("/crates/core/tests/fixtures/xar/apple-hardlink.xar")).arrayBuffer(),
        );
        const source = {
          size: bytes.length,
          stability: "immutable" as const,
          read: (offset: number, length: number) => Promise.resolve(bytes.subarray(offset, offset + length)),
        };
        const items = [
          { path: "alias", offset: 4, length: 8 },
          { path: "original", offset: 0, length: 3 },
        ];
        const previews = [];
        for (const transport of ["transfer", "shared"] as const) {
          for (const backend of ["portable-batch", "wasm-batch", "shared-wasm"] as const) {
            const options = {
              transport,
              createWorker: () =>
                new Worker(
                  `/tests/browser/fixtures/xar.worker.ts?backend=${backend}&delivery=${delivery}&variant=${variant}`,
                  { type: "module" },
                ),
            };
            const selections = backend === "shared-wasm"
              ? await readSharedXarBatchAt(source, items, { ...options, module })
              : await readXarBatchWorker(source, items, options);
            previews.push(selections.map(({ bytes, archived }) => [new TextDecoder().decode(bytes), archived]));
          }
        }
        return previews;
      }, { variant, delivery });
      expect(previews).toEqual(Array.from({ length: 6 }, () => [["hardlink", "verified"], ["The", "verified"]]));
    });
  }
}
