/** Explicit live endpoint conformance suite. Requires a disposable Silo bucket. @module */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { openAddon, openFfi, openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { openSiloObject, siloAt, siloDeadline, siloSizes } from "#harness/silo.ts";
import { readS3Range, S3RangeError, type S3RangeKernel } from "#src/backend/s3/rust.ts";

async function verify(kernel: S3RangeKernel) {
  const object = await openSiloObject();
  const { client, key, fixture } = object;
  const read = (at: number, length: number) => readS3Range(client, kernel, key, at, length, siloDeadline());
  try {
    for (const size of siloSizes) {
      const selected = await read(siloAt, size);
      assert.deepEqual(selected.bytes, fixture.slice(siloAt, siloAt + size));
      assert.ok(selected.etag);
    }
    assert.deepEqual((await read(fixture.length - 5, 100)).bytes, fixture.slice(-5));
    assert.equal((await read(fixture.length + 1, 0)).etag, null);
    await assert.rejects(read(fixture.length, 1), (e) => e instanceof S3RangeError && e.code === -22);
    const replaced = {
      async request(request: Parameters<typeof client.request>[0]) {
        const response = await client.request(request);
        if (request.method === "HEAD") await client.put(key, Uint8Array.of(70), { signal: siloDeadline() });
        return response;
      },
    };
    await assert.rejects(
      readS3Range(replaced, kernel, key, 0, 1, siloDeadline()),
      (e) => e instanceof S3RangeError && e.status === 412 && e.code === -26,
    );
  } finally {
    await object[Symbol.asyncDispose]();
  }
}

describe("Rust ranged reads from Silo", () => {
  it("uses Node-API", () => verify(openAddon()));
  it("uses the C ABI", async () => {
    const native = openFfi();
    try {
      await verify(native);
    } finally {
      native[Symbol.dispose]();
    }
  });
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`uses ${delivery} ${variant} Wasm`, async () => {
        const native = await openWasm(delivery, variant);
        try {
          assert.equal(native.xzSimd, variant === "simd");
          await verify(native);
        } finally {
          native[Symbol.dispose]();
        }
      });
    }
  }
});
