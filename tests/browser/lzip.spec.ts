import { expect, test } from "@playwright/test";
import type { LzipDeliveryType } from "./fixtures/lzip.ts";
import type { LzipWorkerRequestType } from "./fixtures/lzip.worker.ts";

const profiles: LzipDeliveryType[] = [{ variant: "typescript", delivery: "raw" }];
for (const variant of ["scalar", "simd"] as const) {
  for (const delivery of ["raw", "inline", "gzip"] as const) profiles.push({ variant, delivery });
}

for (const profile of profiles) {
  test(`Lzip reads and writes ${profile.variant} ${profile.delivery} members in the page and Workers`, async ({ page }) => {
    await page.goto("/tests/browser/fixtures/xz.html");
    const result = await page.evaluate(async (profile) => {
      if (!crossOriginIsolated) throw new Error("The shared-input case requires an isolated page.");
      const { decodeLzip, encodeLzip } = await import(
        "/tests/browser/fixtures/lzip.ts" as string
      ) as typeof import("./fixtures/lzip.ts");
      const root = "/crates/core/tests/fixtures/lzip/";
      const read = async (name: string) => new Uint8Array(await (await fetch(root + name)).arrayBuffer());
      const [archive, encoded] = await Promise.all([read("concatenated.lz"), read("writer.lz")]);
      const member = archive.subarray(60);
      const content = new TextDecoder();

      async function inWorker(shared: boolean, input: Uint8Array, operation: LzipWorkerRequestType["operation"]) {
        const source = shared ? new SharedArrayBuffer(input.length) : new ArrayBuffer(input.length);
        new Uint8Array(source).set(input);
        const worker = new Worker("/tests/browser/fixtures/lzip.worker.ts", { type: "module" });
        try {
          const reply = new Promise<{ bytes?: Uint8Array; error?: string }>((resolve, reject) => {
            worker.onmessage = ({ data }) => resolve(data);
            worker.onerror = ({ message }) => reject(new Error(message));
            worker.onmessageerror = () => reject(new TypeError("Lzip Worker reply could not be decoded."));
          });
          const request: LzipWorkerRequestType = { ...profile, input: source, operation };
          worker.postMessage(request, source instanceof ArrayBuffer ? [source] : []);
          const { bytes, error } = await reply;
          return {
            detached: source.byteLength === 0,
            output: bytes && (operation === "read" ? content.decode(bytes) : Array.from(bytes)),
            error,
          };
        } finally {
          worker.terminate();
        }
      }

      const damaged = member.slice();
      damaged[61] = damaged[61]! ^ 1;
      const plaintext = Uint8Array.of(0, 128, 255);
      const [transferred, shared, corrupt, written, writtenShared] = await Promise.all([
        inWorker(false, member, "read"),
        inWorker(true, member, "read"),
        inWorker(false, damaged, "read"),
        inWorker(false, plaintext, "write"),
        inWorker(true, plaintext, "write"),
      ]);
      return {
        direct: content.decode(await decodeLzip(member, profile)),
        transferred,
        shared,
        corrupt,
        written,
        writtenShared,
        directWrite: Array.from(await encodeLzip(plaintext, profile)),
        expected: Array.from(encoded.subarray(0, 39)),
      };
    }, profile);
    const text = "Second member with a distinct dictionary code.\n";
    expect(result.direct).toBe(text);
    expect(result.transferred).toEqual({ detached: true, output: text });
    expect(result.shared).toEqual({ detached: false, output: text });
    expect(result.corrupt.error).toContain("CRC32");
    expect(result.corrupt.output).toBeUndefined();
    expect(result.directWrite).toEqual(result.expected);
    expect(result.written).toEqual({ detached: true, output: result.expected });
    expect(result.writtenShared).toEqual({ detached: false, output: result.expected });
  });
}
