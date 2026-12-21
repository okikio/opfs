/** Explicit live endpoint conformance suite. Requires a disposable Silo bucket. @module */
import assert from "node:assert/strict";
import { env } from "node:process";
import { describe, it } from "node:test";
import { openAddon, openFfi, openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { openSiloObject, siloAt, siloDeadline, siloSizes } from "#harness/silo.ts";
import { createS3Session, createS3UploadDestination, S3SessionSchema } from "#src/backend/s3/transfer.ts";
import { readS3Range, type S3MultipartKernel, S3RangeError, type S3RangeKernel } from "#src/backend/s3/rust.ts";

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

async function verifyMultipart(backend?: Partial<S3MultipartKernel>) {
  const partSize = 5 * 1024 * 1024;
  if (backend) assert.equal(typeof backend.planS3Multipart, "function");
  const plan = backend?.planS3Multipart?.bind(backend);
  let plans = 0;
  const native = plan
    ? {
      planS3Multipart(frame: Uint8Array<ArrayBuffer>, result: Uint8Array<ArrayBuffer>) {
        plans++;
        return plan(frame, result);
      },
    }
    : undefined;
  await using object = await openSiloObject({
    partSize,
    multipart: { maxInFlightBytes: partSize, ...(native ? { native } : {}) },
  });
  const { client, key } = object;
  const bytes = Uint8Array.from({ length: partSize + 16381 }, (_, i) => (i * 71 + (i >>> 8)) % 251);
  // Explicit uneven source spans decouple producer chunks from S3 part boundaries.
  let offset = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(offset + 65497, bytes.length);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
  const result = await client.put(key, source, { size: bytes.length, signal: siloDeadline() });
  assert.equal(result.size, bytes.length);
  assert.ok(result.etag);
  assert.equal(source.locked, false);
  assert.equal(plans, native ? 1 : 0);
  const stat = await client.head(key, { signal: siloDeadline() });
  assert.equal(stat?.etag, result.etag);
  const body = await client.get(key, { signal: siloDeadline() });
  assert.deepEqual(new Uint8Array(await new Response(body).arrayBuffer()), bytes);
}

describe("Known-size multipart uploads to Silo", () => {
  it("uses restricted-capable TypeScript admission", () => verifyMultipart());
  it("uses Node-API admission", () => verifyMultipart(openAddon()));
  it(
    "uses the C ABI admission",
    { skip: env.OPFS_SILO_C_HOST ? "The C helper only supports reads." : false },
    async () => {
      using native = openFfi(true);
      await verifyMultipart(native);
    },
  );
  it("reconciles a persisted budgeted session after Silo commits and the completion receipt is lost", async () => {
    const width = 5 * 1024 * 1024;
    let completions = 0;
    await using object = await openSiloObject({
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const response = await fetch(request);
        if (request.method === "POST" && new URL(request.url).searchParams.has("uploadId")) {
          assert.equal(response.status, 200);
          assert.match(await response.text(), /CompleteMultipartUploadResult/);
          completions++;
          throw new Error("fixture dropped acknowledgement after Silo committed");
        }
        return response;
      },
    });
    using native = await openWasm("inline", "scalar");
    assert.ok(native.planS3Multipart);
    const token = crypto.randomUUID().replaceAll("-", "");
    const size = width + 3;
    const session = await createS3Session(object.client, {
      key: object.key,
      token,
      size,
      partBytes: width,
      multipart: { maxInFlightBytes: width, native },
    });
    const persisted = JSON.stringify(session);
    const destination = createS3UploadDestination(object.client, session);
    await destination.write(0, new Uint8Array(width).fill(19));
    await destination.write(width, Uint8Array.of(37, 38, 39));
    await assert.rejects(destination.finish!(), { effect: "unknown" });
    const reopened = createS3UploadDestination(object.client, S3SessionSchema.parse(JSON.parse(persisted)));
    assert.deepEqual(await reopened.finish!(), { offset: size, size, complete: true });
    assert.equal(completions, 1);
    const body = await object.client.get(object.key, { signal: siloDeadline() });
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    assert.equal(bytes.length, size);
    assert.ok(bytes.subarray(0, width).every((byte) => byte === 19));
    assert.deepEqual(bytes.slice(-3), Uint8Array.of(37, 38, 39));
  });
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`uses ${delivery} ${variant} Wasm admission`, async () => {
        using native = await openWasm(delivery, variant);
        await verifyMultipart(native);
      });
    }
  }
});
