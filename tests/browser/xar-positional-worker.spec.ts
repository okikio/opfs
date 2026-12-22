import { expect, test } from "@playwright/test";
import fixtures from "../fixtures/xar/independent.json" with { type: "json" };

const xz = fixtures.objects.find(({ compression }) => compression === "xz")!;

for (const variant of ["portable", "scalar", "simd"] as const) {
  for (const delivery of variant === "portable" ? ["inline"] as const : ["raw", "inline", "gzip"] as const) {
    for (const transport of ["transfer", "shared"] as const) {
      test(`pulls positional XAR in a ${variant} ${delivery} Worker over ${transport}`, async ({ page }) => {
        await page.goto("/tests/browser/fixtures/xz.html");
        const result = await page.evaluate(async ({ variant, delivery, transport, base64 }) => {
          const { readXarBatchWorker } = await import(
            "/src/archive/xar/mod.ts" as string
          ) as typeof import("../../src/archive/xar/mod.ts");
          const prefix = new Uint8Array(
            await (await fetch("/crates/core/tests/fixtures/xar/sparse-prefix.xar")).arrayBuffer(),
          );
          const member = prefix.length + 2 ** 32 + 123;
          const calls: [number, number][] = [];
          let retired = 0;
          const open = () => {
            const backend = variant === "portable" ? "portable-batch" : "wasm-batch";
            const worker = new Worker(
              `/tests/browser/fixtures/xar.worker.ts?backend=${backend}&variant=${variant}&delivery=${delivery}`,
              { type: "module" },
            );
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage: worker.postMessage.bind(worker),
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
              calls.push([offset, length]);
              if (offset < prefix.length) return Promise.resolve(prefix.subarray(offset, offset + length));
              if (offset < member || length > 65536) throw new Error("Worker read outside the fixture");
              return Promise.resolve(new Uint8Array(length).fill(offset === member + 8 ? 65 : 66));
            },
          };
          const previews = await readXarBatchWorker(source, [
            { path: "sparse", offset: 8, length: 4 },
            { path: "sparse", offset: 4, length: 1 },
          ], { transport, createWorker: open });
          const archive = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
          const [verified] = await readXarBatchWorker(
            {
              size: archive.length,
              stability: "immutable",
              read: (offset, length) => Promise.resolve(archive.subarray(offset, offset + length)),
            },
            [{ path: "hello.txt", offset: 9, length: 7 }],
            { transport, createWorker: open },
          );
          return {
            windows: calls,
            prefixLength: prefix.length,
            member,
            retired,
            previews: previews.map(({ bytes }) => Array.from(bytes)),
            compressed: new TextDecoder().decode(verified!.bytes),
            checksum: verified!.extracted,
          };
        }, { variant, delivery, transport, base64: xz.base64 });
        expect(result.windows).toEqual([
          [0, 28],
          [28, result.prefixLength - 28],
          [result.member + 8, 4],
          [result.member + 4, 1],
        ]);
        expect(result.previews).toEqual([[65, 65, 65, 65], [66]]);
        expect(result.compressed).toBe("XAR ora");
        expect(result.checksum).toBe("verified");
        expect(result.retired).toBe(2);
      });
    }
  }
}

for (const transport of ["transfer", "shared"] as const) {
  test(`positional XAR Worker cancels and retires an in-flight ${transport} source`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const observed = await page.evaluate(async (transport) => {
      const { readXarBatchWorker } = await import(
        "/src/archive/xar/mod.ts" as string
      ) as typeof import("../../src/archive/xar/mod.ts");
      const prefix = new Uint8Array(
        await (await fetch("/crates/core/tests/fixtures/xar/sparse-prefix.xar")).arrayBuffer(),
      );
      const member = prefix.length + 2 ** 32 + 123;
      let retired = 0;
      const createWorker = () => {
        const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=wasm-batch&delivery=inline", {
          type: "module",
        });
        return {
          addEventListener: worker.addEventListener.bind(worker),
          removeEventListener: worker.removeEventListener.bind(worker),
          postMessage: worker.postMessage.bind(worker),
          terminate: () => {
            retired++;
            worker.terminate();
          },
        };
      };
      const first = { path: "sparse", offset: 8, length: 4 };
      const second = { path: "sparse", offset: 0, length: 65553 };
      const reason = { status: "expired source" };
      let forwardedAbort = false;
      const abort = new AbortController();
      const source = {
        size: member + 65553,
        stability: "caller" as const,
        async read(offset: number, length: number) {
          if (offset < prefix.length) return prefix.subarray(offset, offset + length);
          if (offset === member + 65536) throw reason;
          return new Uint8Array(length).fill(65);
        },
      };
      const failure = await readXarBatchWorker(source, [first, second], { createWorker, transport }).then(
        () => false,
        (error: unknown) => error === reason,
      );
      const cancelled = await readXarBatchWorker(
        {
          ...source,
          async read(offset, length, options) {
            if (offset === member + 8) {
              options?.signal?.addEventListener("abort", () => {
                forwardedAbort = options.signal?.reason === reason;
              }, { once: true });
              abort.abort(reason);
            }
            return await source.read(offset, length);
          },
        },
        [first],
        { createWorker, transport, signal: abort.signal },
      ).then(
        () => false,
        (error: unknown) => error === reason,
      );
      const retry = await readXarBatchWorker(source, [first], { createWorker, transport });
      return { failure, cancelled, forwardedAbort, retired, retry: Array.from(retry[0]!.bytes) };
    }, transport);
    expect(observed).toEqual({
      failure: true,
      cancelled: true,
      forwardedAbort: true,
      retired: 3,
      retry: [65, 65, 65, 65],
    });
  });
}

test("positional XAR Worker times out an outstanding provider read", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const result = await page.evaluate(async () => {
    const { readXarBatchWorker } = await import(
      "/src/archive/xar/mod.ts" as string
    ) as typeof import("../../src/archive/xar/mod.ts");
    let retired = 0, contacted = 0, forwardedAbort = false;
    const request = readXarBatchWorker(
      {
        size: 100,
        stability: "caller",
        read(_offset, _length, { signal } = {}) {
          contacted++;
          return new Promise<Uint8Array>((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              forwardedAbort = true;
              reject(signal.reason);
            }, { once: true });
          });
        },
      },
      [{ path: "sparse", offset: 0, length: 1 }],
      {
        replyTimeoutMs: 2000,
        createWorker() {
          const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=portable-batch", { type: "module" });
          return {
            addEventListener: worker.addEventListener.bind(worker),
            removeEventListener: worker.removeEventListener.bind(worker),
            postMessage: worker.postMessage.bind(worker),
            terminate() {
              retired++;
              worker.terminate();
            },
          };
        },
      },
    );
    const timeout = await request.then(() => false, (error: Error) => error.message.includes("did not reply"));
    return { timeout, contacted, forwardedAbort, retired };
  });
  expect(result).toEqual({ timeout: true, contacted: 1, forwardedAbort: true, retired: 1 });
});
