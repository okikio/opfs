import { env } from "node:process";
import { expect, test } from "@playwright/test";

test("XZ Workers decode disjoint ranges in one shared Wasm memory", async ({ page }) => {
  test.skip(env.OPFS_TEST_XZ_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");

  const results = await page.evaluate(async () => {
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const source = new Uint8Array(await (await fetch("/crates/core/tests/fixtures/xz.xz")).arrayBuffer());
    const calls = [{ source: 0, offset: 4000, size: 96 }, { source: 0, offset: 4096, size: 4096 }, {
      source: 0,
      offset: 8192,
      size: 408,
    }];
    return (await readShared("xz", [source], calls)).map(({ outputs, statuses, simd }) => ({
      statuses,
      simd,
      correct: outputs.every((bytes, lane) =>
        bytes.every((byte, index) => {
          const at = calls[lane]!.offset + index;
          return byte === (at * 71 + Math.floor(at / 256)) % 256;
        })
      ),
    }));
  });
  expect(results).toHaveLength(6);
  for (const result of results) expect(result).toEqual({ statuses: [0, 0, 0], correct: true, simd: true });
});

test("the public XZ reader owns the shared snapshot, Worker lanes and verified results", async ({ page }) => {
  test.skip(env.OPFS_TEST_XZ_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");
  const receipts = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, compileSharedWasm, readSharedXz } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const source = new Uint8Array(await (await fetch("/crates/core/tests/fixtures/xz.xz")).arrayBuffer());
    const fixtureResponse = await fetch("/tests/fixtures/xz/independent.json");
    if (!fixtureResponse.ok) throw new Error("Missing independent XZ cases.");
    const fixtures: { cases: { name: string; archive: string; body: string }[] } = await fixtureResponse.json();
    const names = ["crc32-empty", "crc32-padded", "none-literal", "crc64-vector", "sha256-refusal"];
    const supported = fixtures.cases.filter(({ name }) => names.includes(name));
    const decode = (text: string) => Uint8Array.from(atob(text), (value) => value.charCodeAt(0));
    const ranges = [{ offset: 4090, length: 25 }, { offset: 8192, length: 408 }, { offset: 1, length: 4 }, {
      offset: 8600,
      length: 0,
    }];
    const results = [];
    for (const variant of ["scalar", "simd"] as const) {
      for (const delivery of ["raw", "inline", "gzip"] as const) {
        const module = delivery === "raw"
          ? await compileSharedWasm(
            await fetch(`/src/native/shared/${variant === "simd" ? "opfs-simd" : "opfs"}.wasm`),
          )
          : await compileEmbeddedSharedWasm(variant, delivery);
        const backing = new Uint8Array(source.length + 11);
        backing.set(source, 6);
        const view = backing.subarray(6, 6 + source.length);
        const memory = new Set<WebAssembly.Memory>();
        const destinations = new Set<number>();
        let retired = 0;
        const output = await readSharedXz(view, ranges, {
          module,
          createWorker() {
            // The reader must capture the range of the source view before invoking the factory.
            view.fill(0);
            const worker = new Worker("/tests/browser/fixtures/xz.shared.worker.ts", { type: "module" });
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(data, transfer?: Transferable[] | StructuredSerializeOptions) {
                memory.add(data.memory);
                destinations.add(data.output);
                worker.postMessage(data, Array.isArray(transfer) ? { transfer } : transfer);
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        });
        const profiles = [];
        for (const fixture of supported) {
          const plain = decode(fixture.body);
          const [actual] = await readSharedXz(decode(fixture.archive), [{ offset: 0, length: plain.length }], {
            module,
            createWorker: () => new Worker("/tests/browser/fixtures/xz.shared.worker.ts", { type: "module" }),
          });
          profiles.push(actual?.length === plain.length && actual.every((byte, at) => byte === plain[at]));
        }
        results.push({
          retired,
          profiles,
          arenas: memory.size,
          destinations: destinations.size,
          own: output.every((bytes) => bytes.buffer instanceof ArrayBuffer) &&
            new Set(output.map((bytes) => bytes.buffer)).size === ranges.length,
          attached: view.length === source.length,
          exact: output.every((bytes, i) =>
            bytes.length === ranges[i]!.length && bytes.every((byte, index) => {
              const at = ranges[i]!.offset + index;
              return byte === (at * 71 + Math.floor(at / 256)) % 256;
            })
          ),
        });
      }
    }
    return results;
  });
  expect(receipts).toEqual(Array.from({ length: 6 }, () => ({
    retired: 4,
    profiles: [true, true, true, true, true],
    arenas: 1,
    destinations: 4,
    own: true,
    attached: true,
    exact: true,
  })));
});

test("the public XZ reader retires every Worker when range admission or execution fails", async ({ page }) => {
  test.skip(env.OPFS_TEST_XZ_SHARED !== "1", "Run with the opt-in shared Wasm build.");
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, readSharedXz } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm("simd", "inline");
    const source = new Uint8Array(await (await fetch("/crates/core/tests/fixtures/xz.xz")).arrayBuffer());
    const { openXz } = await import(
      "/src/archive/xz/mod.ts" as string
    ) as typeof import("../../src/archive/xz/mod.ts");
    const { createByteSource } = await import(
      "/src/source.ts" as string
    ) as typeof import("../../src/source.ts");
    const archive = await openXz(createByteSource(source));
    const { checkOffset } = archive.blocks[0]!;
    const invalid = source.slice();
    invalid[0] = invalid[0]! ^ 1;
    const badChecksum = source.slice();
    badChecksum[checkOffset] = badChecksum[checkOffset]! ^ 1;
    const privateModule = await WebAssembly.compileStreaming(fetch("/src/native/opfs.wasm"));
    const results = [];
    for (
      const mode of [
        "budget",
        "private-module",
        "range",
        "invalid",
        "checksum",
        "early",
        "timeout",
        "abort",
        "factory-abort",
        "factory-fail",
      ] as const
    ) {
      const cancellation = new AbortController();
      const reason = new Error("XZ request cancelled");
      const failed = new Error("XZ Worker factory failed");
      const dispatched = Promise.withResolvers<void>();
      let opened = 0;
      let posted = 0;
      let retired = 0;
      const pending = readSharedXz(
        mode === "invalid" ? invalid : mode === "checksum" ? badChecksum : source,
        [{ offset: 1, length: mode === "budget" ? 16 * 1024 * 1024 : 14 }, {
          offset: mode === "range" ? 999999 : 4096,
          length: 12,
        }],
        {
          module: mode === "private-module" ? privateModule : module,
          signal: cancellation.signal,
          replyTimeoutMs: mode === "timeout" ? 40 : 3000,
          createWorker() {
            if (mode === "factory-fail" && opened === 1) throw failed;
            opened++;
            const query = mode === "early"
              ? "?mode=early"
              : mode === "timeout" || mode === "abort"
              ? "?mode=silent"
              : "";
            const worker = new Worker(`/tests/browser/fixtures/xz.shared.worker.ts${query}`, { type: "module" });
            if (mode === "factory-abort" && opened === 2) cancellation.abort(reason);
            return {
              addEventListener: worker.addEventListener.bind(worker),
              removeEventListener: worker.removeEventListener.bind(worker),
              postMessage(data: unknown) {
                worker.postMessage(data);
                if (++posted === 2) dispatched.resolve();
              },
              terminate() {
                retired++;
                worker.terminate();
              },
            };
          },
        },
      ).then(
        () => "resolved",
        (error: { code?: string; name?: string; message?: string }) =>
          error === reason ? "abort-reason" : error === failed ? "factory-error" : error.code ??
            (error.message?.includes("did not reply") ? "timeout-error" : error.name),
      );
      if (mode === "abort") {
        await dispatched.promise;
        cancellation.abort(reason);
      }
      results.push({ mode, failure: await pending, opened, posted, retired });
    }
    const [retry] = await readSharedXz(source, [{ offset: 1, length: 1 }], {
      module,
      createWorker: () => new Worker("/tests/browser/fixtures/xz.shared.worker.ts", { type: "module" }),
    });
    return { results, recovered: retry?.[0] === 71 };
  });
  expect(results.recovered).toBe(true);
  expect(results.results).toEqual([
    { mode: "budget", failure: "budget-exceeded", opened: 0, posted: 0, retired: 0 },
    { mode: "private-module", failure: "TypeError", opened: 0, posted: 0, retired: 0 },
    { mode: "range", failure: "RangeError", opened: 2, posted: 2, retired: 2 },
    { mode: "invalid", failure: "invalid-archive", opened: 2, posted: 2, retired: 2 },
    { mode: "checksum", failure: "checksum-mismatch", opened: 2, posted: 2, retired: 2 },
    { mode: "early", failure: "TypeError", opened: 2, posted: 2, retired: 2 },
    { mode: "timeout", failure: "timeout-error", opened: 2, posted: 2, retired: 2 },
    { mode: "abort", failure: "abort-reason", opened: 2, posted: 2, retired: 2 },
    { mode: "factory-abort", failure: "abort-reason", opened: 2, posted: 0, retired: 2 },
    { mode: "factory-fail", failure: "factory-error", opened: 1, posted: 0, retired: 1 },
  ]);
});
