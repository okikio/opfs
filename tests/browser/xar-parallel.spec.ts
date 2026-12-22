import { expect, test } from "@playwright/test";
import fixtures from "../fixtures/xar/independent.json" with { type: "json" };

const fixture = fixtures.objects.find(({ algorithm, compression }) =>
  algorithm === "sha256" && compression === "gzip"
)!;

const bzip = fixtures.objects.find(({ compression }) => compression === "bzip2")!;

const lzma = fixtures.objects.find(({ compression }) => compression === "lzma")!;
const xz = fixtures.objects.find(({ compression }) => compression === "xz")!;

for (
  const [member, textPacked, dataPacked] of [
    [fixture, 28, 284],
    [bzip, 62, 493],
    [lzma, 44, 258],
    [xz, 76, 304],
  ] as const
) {
  for (const variant of ["scalar", "simd"] as const) {
    for (const delivery of ["raw", "inline", "gzip"] as const) {
      test(`XAR ${member.compression} batches four selections in one ${variant} shared arena via ${delivery}`, async ({ page }) => {
        await page.goto("/tests/browser/fixtures/xz.html");
        const result = await page.evaluate(async ({ base64, variant, delivery }) => {
          const { compileEmbeddedSharedWasm, compileSharedWasm, readSharedXarBatch } = await import(
            "/src/native/shared.ts" as string
          ) as typeof import("../../src/native/shared.ts");
          const module = delivery === "raw"
            ? await compileSharedWasm(await fetch(`/src/native/shared/opfs${variant === "simd" ? "-simd" : ""}.wasm`))
            : await compileEmbeddedSharedWasm(variant, delivery);
          const bytes = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
          const ranges = [
            { path: "hello.txt", offset: 9, length: 7 },
            { path: "nested/data.bin", offset: 252, length: 8 },
            { path: "empty", offset: 0, length: 0 },
            { path: "hello.txt", offset: 0, length: 8 },
          ];
          interface LaneType {
            readonly memory: WebAssembly.Memory;
            readonly input: number;
            readonly stack: number;
            readonly tls: number;
            readonly path: number;
            readonly output: number;
            readonly receipt: number;
            readonly state: number;
          }
          const lanes: LaneType[] = [];
          const delivered: number[] = [];
          const releaseFirst = Promise.withResolvers<void>();
          let opened = 0;
          let retired = 0;
          const results = await readSharedXarBatch(bytes, ranges, {
            module,
            createWorker() {
              const index = opened++;
              const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=shared-wasm", {
                type: "module",
              });
              const target = new EventTarget();
              worker.addEventListener("error", () => target.dispatchEvent(new Event("error")));
              worker.addEventListener("messageerror", () => target.dispatchEvent(new Event("messageerror")));
              worker.addEventListener("message", async ({ data }) => {
                if (index === 0) await releaseFirst.promise;
                delivered.push(index);
                target.dispatchEvent(new MessageEvent("message", { data }));
                if (delivered.length === ranges.length - 1) releaseFirst.resolve();
              });
              return {
                addEventListener: target.addEventListener.bind(target),
                removeEventListener: target.removeEventListener.bind(target),
                postMessage(job: unknown) {
                  lanes.push(job as LaneType);
                  worker.postMessage(job);
                },
                terminate() {
                  retired++;
                  releaseFirst.resolve();
                  worker.terminate();
                },
              };
            },
          });
          return {
            receipts: results.map(({ bytes, ...receipt }) => ({ bytes: Array.from(bytes), ...receipt })),
            distinctOutputs: new Set(results.map(({ bytes }) => bytes.buffer)).size,
            oneArchive: lanes.every((lane) => lane.memory === lanes[0]?.memory && lane.input === lanes[0]?.input),
            distinctRegions: (["stack", "tls", "path", "output", "receipt", "state"] as const)
              .every((field) => new Set(lanes.map((lane) => lane[field])).size === ranges.length),
            sourceAttached: bytes.length,
            opened,
            retired,
            firstRequestDeliveredLast: delivered.at(-1) === 0,
          };
        }, { base64: member.base64, variant, delivery });
        expect(result).toEqual({
          receipts: [
            {
              bytes: [88, 65, 82, 32, 111, 114, 97],
              packedBytes: textPacked,
              decodedBytes: 20,
              archived: "verified",
              extracted: "verified",
            },
            {
              bytes: [252, 253, 254, 255, 0, 1, 2, 3],
              packedBytes: dataPacked,
              decodedBytes: 768,
              archived: "verified",
              extracted: "verified",
            },
            { bytes: [], packedBytes: 0, decodedBytes: 0, archived: "not-provided", extracted: "not-provided" },
            {
              bytes: [97, 117, 116, 104, 111, 114, 101, 100],
              packedBytes: textPacked,
              decodedBytes: 20,
              archived: "verified",
              extracted: "verified",
            },
          ],
          distinctOutputs: 4,
          oneArchive: true,
          distinctRegions: true,
          sourceAttached: atob(member.base64).length,
          opened: 4,
          retired: 4,
          firstRequestDeliveredLast: true,
        });
      });
    }
  }
}

test("XAR batches retire every acquired lane and withhold partial output on failure", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async (base64) => {
    const { compileEmbeddedSharedWasm, readSharedXarBatch } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm("simd");
    const original = Uint8Array.from(atob(base64), (byte) => byte.charCodeAt(0));
    const damaged = original.slice();
    const heap = 28 + Number(new DataView(damaged.buffer).getBigUint64(8));
    damaged[heap + 51] = damaged[heap + 51]! ^ 1;
    const observed = [];
    for (const mode of ["budget", "factory", "duplicate", "checksum", "timeout", "abort", "retry"] as const) {
      const controller = new AbortController();
      const reason = new Error("XAR batch cancelled");
      const failed = new Error("XAR Worker factory failed");
      let opened = 0;
      let posted = 0;
      let retired = 0;
      let first: ReturnType<typeof endpoint> | undefined;
      const endpoint = (index: number) => {
        const backend = mode === "timeout" && index === 1 ? "silent" : "shared-wasm";
        const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=" + backend, { type: "module" });
        return {
          addEventListener: worker.addEventListener.bind(worker),
          removeEventListener: worker.removeEventListener.bind(worker),
          postMessage(job: unknown) {
            posted++;
            worker.postMessage(job);
            if (mode === "abort" && index === 1) controller.abort(reason);
          },
          terminate() {
            retired++;
            worker.terminate();
          },
        };
      };
      const ranges = [
        { path: "nested/data.bin", offset: 252, length: mode === "budget" ? 16 * 1024 * 1024 : 8 },
        { path: "hello.txt", offset: 9, length: 7 },
      ];
      const result = await readSharedXarBatch(mode === "checksum" ? damaged : original, ranges, {
        module,
        signal: controller.signal,
        replyTimeoutMs: mode === "timeout" ? 50 : 3000,
        createWorker() {
          if (mode === "factory" && opened === 1) throw failed;
          if (mode === "duplicate" && first) return first;
          const worker = endpoint(opened++);
          first ??= worker;
          return worker;
        },
      }).then(
        (results) => new TextDecoder().decode(results[1]?.bytes),
        (error: { code?: string; message?: string }) =>
          error === failed ? "factory" : error === reason ? "abort" : error.code ??
            (error.message?.includes("did not reply")
              ? "timeout"
              : error.message?.includes("own Worker")
              ? "duplicate"
              : "unexpected"),
      );
      observed.push({ mode, result, opened, posted, retired });
    }
    return observed;
  }, fixture.base64);
  expect(results).toEqual([
    { mode: "budget", result: "budget-exceeded", opened: 0, posted: 0, retired: 0 },
    { mode: "factory", result: "factory", opened: 1, posted: 0, retired: 1 },
    { mode: "duplicate", result: "duplicate", opened: 1, posted: 0, retired: 1 },
    { mode: "checksum", result: "checksum-mismatch", opened: 2, posted: 2, retired: 2 },
    { mode: "timeout", result: "timeout", opened: 2, posted: 2, retired: 2 },
    { mode: "abort", result: "abort", opened: 2, posted: 2, retired: 2 },
    { mode: "retry", result: "XAR ora", opened: 2, posted: 2, retired: 2 },
  ]);
});

test("XAR copies owned selections after shared Wasm memory grows", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const actual = await page.evaluate(async () => {
    const { compileEmbeddedSharedWasm, readSharedXarBatch } = await import(
      "/src/native/shared.ts" as string
    ) as typeof import("../../src/native/shared.ts");
    const module = await compileEmbeddedSharedWasm("scalar");
    const payload = new Uint8Array(12 * 1024 * 1024).fill(65);
    const zlib = async (bytes: Uint8Array<ArrayBuffer>) =>
      new Uint8Array(
        await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate")))
          .arrayBuffer(),
      );
    const packed = await zlib(payload);
    const xml = new TextEncoder().encode(
      "<xar><toc><file id='1'><name>data</name><type>file</type><data><offset>0</offset><length>" +
        packed.length + "</length><size>" + payload.length +
        "</size><encoding style='application/x-gzip'/></data></file></toc></xar>",
    );
    const toc = await zlib(xml);
    const archive = new Uint8Array(28 + toc.length + packed.length);
    const header = new DataView(archive.buffer);
    header.setUint32(0, 0x78617221);
    header.setUint16(4, 28);
    header.setUint16(6, 1);
    header.setBigUint64(8, BigInt(toc.length));
    header.setBigUint64(16, BigInt(xml.length));
    archive.set(toc, 28);
    archive.set(packed, 28 + toc.length);

    let firstView: SharedArrayBuffer | undefined;
    let memory: WebAssembly.Memory | undefined;
    const starts = [0, 64 * 1024, 4 * 1024 * 1024, payload.length - 16];
    const result = await readSharedXarBatch(archive, starts.map((offset) => ({ path: "data", offset, length: 16 })), {
      module,
      createWorker() {
        const worker = new Worker("/tests/browser/fixtures/xar.worker.ts?backend=shared-wasm", { type: "module" });
        return {
          addEventListener: worker.addEventListener.bind(worker),
          removeEventListener: worker.removeEventListener.bind(worker),
          postMessage(job: unknown) {
            memory ??= (job as { memory: WebAssembly.Memory }).memory;
            firstView ??= memory.buffer as SharedArrayBuffer;
            worker.postMessage(job);
          },
          terminate: worker.terminate.bind(worker),
        };
      },
    });
    return {
      grewDuringRead: !!memory && !!firstView && memory.buffer.byteLength > firstView.byteLength,
      exact: result.every(({ bytes, decodedBytes, packedBytes }) =>
        bytes.length === 16 && bytes.every((byte) => byte === 65) && decodedBytes === payload.length &&
        packedBytes === packed.length
      ),
    };
  });
  expect(actual).toEqual({ grewDuringRead: true, exact: true });
});
