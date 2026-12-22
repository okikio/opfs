import { expect, test } from "@playwright/test";
import fixture from "../fixtures/bzip/independent.json" with { type: "json" };

const { packed, body } = fixture.fixtures.find(({ name }) => name === "multiblock")!;

for (const transport of ["transfer", "shared"] as const) {
  test(`BZip2 verifies each block through a dedicated ${transport} Worker`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const proof = await page.evaluate(async ({ packed, body, transport }) => {
      const { createBzipDecoder } = await import(
        "/src/codec/bzip/mod.ts" as string
      ) as typeof import("../../src/codec/bzip/mod.ts");
      const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
      const fromBase64 = (value: string) => Uint8Array.from(atob(value), (byte) => byte.charCodeAt(0));
      const source = createBlobSource(new Blob([fromBase64(packed)]));
      const baseline = createBzipDecoder(source);
      await new Response(baseline.stream).arrayBuffer();
      const receipt = await baseline.finished;
      let opened = 0;
      let retired = 0;
      let requests = 0;
      let ownership = true;
      const worker = createBzipDecoder(source, {
        maxSteps: receipt.steps,
        maxDecodedBytes: receipt.work.decodedBytes,
        verificationWorker: {
          transport,
          createWorker() {
            opened++;
            const endpoint = new Worker("/tests/browser/fixtures/bzip-block.worker.ts", { type: "module" });
            return {
              addEventListener: endpoint.addEventListener.bind(endpoint),
              removeEventListener: endpoint.removeEventListener.bind(endpoint),
              postMessage(job: unknown, options?: Transferable[] | StructuredSerializeOptions) {
                const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
                const buffer = (job as { table: Uint32Array }).table.buffer;
                endpoint.postMessage(job, transfer);
                requests++;
                ownership &&= transport === "transfer"
                  ? transfer.length === 1 && buffer.byteLength === 0
                  : transfer.length === 0 && buffer instanceof SharedArrayBuffer && buffer.byteLength > 0;
              },
              terminate() {
                retired++;
                endpoint.terminate();
              },
            };
          },
        },
      });
      const bytes = new Uint8Array(await new Response(worker.stream).arrayBuffer());
      const expected = fromBase64(body);
      const { memoryBytes, ...actual } = await worker.finished;
      const { memoryBytes: baselineMemory, ...reference } = receipt;
      return {
        exact: bytes.length === expected.length && bytes.every((byte, i) => byte === expected[i]),
        actual,
        reference,
        memory: memoryBytes - baselineMemory,
        opened,
        retired,
        requests,
        ownership,
      };
    }, { packed, body, transport });
    expect(proof.actual).toEqual(proof.reference);
    expect(proof).toMatchObject({
      exact: true,
      memory: transport === "shared" ? 4 : 0,
      opened: 1,
      retired: 1,
      requests: proof.reference.verifiedBlocks,
      ownership: true,
    });
  });
}

test("BZip2 rejects before publication and retires a Worker on cancellation", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const results = await page.evaluate(async (packed) => {
    const { createBzipDecoder } = await import(
      "/src/codec/bzip/mod.ts" as string
    ) as typeof import("../../src/codec/bzip/mod.ts");
    const { createBlobSource } = await import("/src/source.ts" as string) as typeof import("../../src/source.ts");
    const results = [];
    for (const mode of ["crc", "budget", "cancel"] as const) {
      const bytes = Uint8Array.from(atob(packed), (value) => value.charCodeAt(0));
      if (mode === "crc") bytes[10] = bytes[10]! ^ 128;
      let retired = 0;
      let sent!: () => void;
      const posted = new Promise<void>((resolve) => sent = resolve);
      const decoder = createBzipDecoder(createBlobSource(new Blob([bytes])), {
        ...(mode === "budget" ? { maxDecodedBytes: 120_000 } : {}),
        verificationWorker: {
          createWorker() {
            const endpoint = new Worker("/tests/browser/fixtures/bzip-block.worker.ts", { type: "module" });
            return {
              addEventListener: endpoint.addEventListener.bind(endpoint),
              removeEventListener: endpoint.removeEventListener.bind(endpoint),
              postMessage(job: unknown, options?: Transferable[] | StructuredSerializeOptions) {
                const transfer = Array.isArray(options) ? options : options?.transfer ?? [];
                endpoint.postMessage(job, transfer);
                sent();
              },
              terminate() {
                retired++;
                endpoint.terminate();
              },
            };
          },
        },
      });
      const reader = decoder.stream.getReader();
      const read = reader.read().then((next) => next.done ? "eof" : "published", (error) => error.code);
      if (mode === "cancel") {
        await posted;
        await reader.cancel();
      }
      const outcome = await read;
      const finished = await decoder.finished.then((receipt) => receipt.status, (error) => error.code);
      results.push({ mode, outcome, finished, retired });
    }
    return results;
  }, packed);
  expect(results).toEqual([
    { mode: "crc", outcome: "checksum-mismatch", finished: "checksum-mismatch", retired: 1 },
    { mode: "budget", outcome: "budget-exceeded", finished: "budget-exceeded", retired: 1 },
    { mode: "cancel", outcome: "eof", finished: "cancelled", retired: 1 },
  ]);
});
