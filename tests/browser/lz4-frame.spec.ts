import { expect, test } from "@playwright/test";
import type { Lz4RequestType } from "./fixtures/lz4-frame.worker.ts";

test("LZ4 frame readers agree across transfers and shared buffers", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const records = await page.evaluate(async () => {
    const { lz4Frames } = await import(
      "/tests/harness/lz4-frame.ts" as string
    ) as typeof import("../harness/lz4-frame.ts");
    const response = await fetch("/crates/core/tests/fixtures/lz4-frame.tsv");
    if (!response.ok) throw new Error("Missing LZ4 wire corpus.");
    const fixtures = lz4Frames(await response.text()).filter(({ profile }) =>
      profile === "linked" || profile === "stored"
    );
    const records = [];
    for (const { wire, plain } of fixtures) {
      for (const variant of ["typescript", "scalar", "simd"] as const) {
        for (const delivery of variant === "typescript" ? ["raw"] as const : ["raw", "inline", "gzip"] as const) {
          for (const shared of [false, true]) {
            const input = shared ? new SharedArrayBuffer(wire.length) : wire.slice().buffer;
            const output = shared ? new SharedArrayBuffer(plain.length) : undefined;
            if (shared) new Uint8Array(input).set(wire);
            const worker = new Worker("/tests/browser/fixtures/lz4-frame.worker.ts", { type: "module" });
            try {
              const reply = new Promise<{ output?: Uint8Array; error?: string }>((resolve, reject) => {
                worker.onmessage = ({ data }) => resolve(data);
                worker.onerror = (event) => reject(new Error(event.message || "Could not load the LZ4 Worker."));
              });
              const job: Lz4RequestType = {
                input,
                variant,
                delivery,
                length: plain.length,
                ...(output ? { output } : {}),
              };
              worker.postMessage(job, shared ? [] : [input as ArrayBuffer]);
              const received = await reply;
              if (received.error) throw new Error(received.error);
              const bytes = output ? new Uint8Array(output) : received.output!;
              records.push({
                exact: bytes.length === plain.length && bytes.every((value, at) => value === plain[at]),
                detached: input.byteLength === 0,
                shared,
                variant,
                delivery,
              });
            } finally {
              worker.terminate();
            }
          }
        }
      }
    }
    return records;
  });
  expect(records).toHaveLength(28);
  for (const record of records) expect(record).toEqual({ ...record, exact: true, detached: !record.shared });
});

test("LZ4 frame ABI verifies independent lanes in one shared Wasm memory", async ({ page }) => {
  await page.goto("/tests/browser/fixtures/xz.html");
  const records = await page.evaluate(async () => {
    const { lz4Frames } = await import(
      "/tests/harness/lz4-frame.ts" as string
    ) as typeof import("../harness/lz4-frame.ts");
    const { readShared } = await import(
      "/tests/browser/fixtures/wasm.shared.ts" as string
    ) as typeof import("./fixtures/wasm.shared.ts");
    const response = await fetch("/crates/core/tests/fixtures/lz4-frame.tsv");
    if (!response.ok) throw new Error("Missing LZ4 wire corpus.");
    const frames = lz4Frames(await response.text()).filter(({ plain }) => plain.length > 0);
    const { wire, plain } = frames.find(({ profile }) => profile === "stored")!;
    const invalid = wire.slice();
    invalid[19] = invalid[19]! ^ 1;
    const calls = frames.map(({ plain }, source) => ({ source, offset: 0, size: plain.length }));
    const results = await readShared("lz4-frame", [...frames.map(({ wire }) => wire), invalid], [
      ...calls,
      { source: frames.length, offset: 0, size: plain.length },
    ]);
    return results.map(({ statuses, outputs, variant, delivery }) => ({
      variant,
      delivery,
      statuses,
      exact: frames.every(({ plain }, i) => outputs[i]!.every((value, at) => value === plain[at])),
      refusedUntouched: outputs[frames.length]!.every((value) => value === 0xa5),
    }));
  });
  expect(records).toHaveLength(6);
  for (const record of records) {
    expect(record).toEqual({ ...record, statuses: [0, 0, 0, 0, -12], exact: true, refusedUntouched: true });
  }
});
