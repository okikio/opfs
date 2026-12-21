/** Exercises and times the installed host adapters against an isolated Silo bucket. @module */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { createS3Client } from "../../src/backend/s3/client.ts";
import { readS3Range, S3RangeError, type S3RangeKernel } from "../../src/backend/s3/rust.ts";
import { createRawEmbeddedWasmNative } from "../../src/native/embedded-raw.ts";
import { createEmbeddedWasmNative } from "../../src/native/embedded.ts";
import { createFfiNative, type FfiHostType } from "../../src/native/ffi.ts";
import { createNodeNative } from "../../src/native/node.ts";
import { createWasmNative } from "../../src/native/wasm.ts";

const { OPFS_SILO_ENDPOINT, OPFS_SILO_BUCKET, OPFS_SILO_CREDENTIALS, OPFS_SILO_C_HOST } = process.env;
if (!OPFS_SILO_ENDPOINT || !OPFS_SILO_BUCKET || !OPFS_SILO_CREDENTIALS?.includes(":")) {
  throw new Error("Set OPFS_SILO_ENDPOINT, OPFS_SILO_BUCKET and OPFS_SILO_CREDENTIALS for a disposable bucket.");
}
const [accessKeyId, secretAccessKey] = OPFS_SILO_CREDENTIALS.split(":", 2) as [string, string];
const client = createS3Client({
  endpoint: OPFS_SILO_ENDPOINT,
  bucket: OPFS_SILO_BUCKET,
  region: "us-east-1",
  credentials: { accessKeyId, secretAccessKey },
});
const dir = process.env.OPFS_NATIVE_DIR ?? ".tmp/native";
const addon = createNodeNative(createRequire(import.meta.url)(resolve(dir, "opfs.node")));
const resources: Disposable[] = [];
const kernels = new Map<string, S3RangeKernel>([["node-api", addon]]);
if (OPFS_SILO_C_HOST) {
  kernels.set("c-abi", {
    checkS3(frame) {
      const result = spawnSync(OPFS_SILO_C_HOST, { input: frame, encoding: "utf8", timeout: 3000 });
      if (result.status !== 0 || !/^-?\d+\s*$/u.test(result.stdout)) {
        throw new Error("C ABI test host did not return a status.");
      }
      return Number(result.stdout);
    },
  });
} else {
  const host = { node: process.getBuiltinModule("node:ffi") } as unknown as FfiHostType;
  const file = process.platform === "darwin" ? "libopfs.dylib" : "libopfs.so";
  const ffi = createFfiNative(resolve(dir, file), host, { s3: true });
  resources.push(ffi);
  kernels.set("c-abi", ffi);
}

const signal = () => AbortSignal.timeout(15_000);
const key = "ranges/雪 Ⅲ.bin";
const fixture = Uint8Array.from({ length: 1024 * 1024 }, (_, index) => index % 251);
const bench = process.argv.includes("--bench");
async function measure(name: string, read: (size: number) => Promise<Uint8Array>) {
  for (const size of [4096, 262144]) {
    const samples: number[] = [];
    const expected = fixture.slice(255, 255 + size);
    for (let index = 0; index < 25; index++) {
      const started = performance.now();
      const bytes = await read(size);
      const elapsed = performance.now() - started;
      assert.deepEqual(bytes, expected);
      if (index >= 5) samples.push(elapsed);
    }
    samples.sort((a, b) => a - b);
    console.log(`${process.arch} ${name} ${size}B p50=${samples[9]!.toFixed(2)}ms p95=${samples[18]!.toFixed(2)}ms`);
  }
}
try {
  if (process.argv.includes("--create-bucket")) {
    const reply = await client.request({ method: "PUT", signal: signal() });
    assert.equal(reply.status, 200, await reply.text());
  }
  await client.put(key, fixture, { signal: signal() });
  for (const variant of ["scalar", "simd"] as const) {
    const path = variant === "scalar" ? "src/native/opfs.wasm" : "src/native/opfs-simd.wasm";
    for (
      const [name, load] of [
        ["raw", () => readFile(path).then(createWasmNative)],
        ["inline", () => createRawEmbeddedWasmNative(variant)],
        ["gzip", () => createEmbeddedWasmNative(variant)],
      ] as const
    ) {
      const wasm = await load();
      resources.push(wasm);
      assert.equal(wasm.xzSimd, variant === "simd");
      kernels.set(`${name}-${variant}`, wasm);
    }
  }

  for (const [name, kernel] of kernels) {
    const operation = (at: number, length: number) => readS3Range(client, kernel, key, at, length, signal());
    const read = await operation(255, 4096);
    assert.deepEqual(read.bytes, fixture.slice(255, 255 + 4096));
    assert.ok(read.etag);
    assert.deepEqual((await operation(fixture.length - 5, 100)).bytes, fixture.slice(-5));
    assert.equal((await operation(fixture.length + 1, 0)).etag, null);
    await assert.rejects(operation(fixture.length, 1), (e) => e instanceof S3RangeError && e.code === -22);
    const replaced = {
      async request(request: Parameters<typeof client.request>[0]) {
        const response = await client.request(request);
        if (request.method === "HEAD") await client.put(key, Uint8Array.of(70), { signal: signal() });
        return response;
      },
    };
    try {
      await assert.rejects(
        readS3Range(replaced, kernel, key, 0, 1, signal()),
        (e) => e instanceof S3RangeError && e.status === 412 && e.code === -26,
      );
    } finally {
      await client.put(key, fixture, { signal: signal() });
    }
    console.log(`${process.arch} ${name}: verified bytes, EOF clamp and stale revision (412)`);
    if (bench) await measure(name, async (size) => (await operation(255, size)).bytes);
  }
  if (bench) {
    await measure("typescript", async (length) => {
      const deadline = signal();
      const metadata = await client.head(key, { signal: deadline });
      assert.ok(metadata?.etag);
      const stream = await client.get(key, {
        at: 255,
        length,
        revision: { kind: "etag", value: metadata.etag },
        signal: deadline,
      });
      return new Uint8Array(await new Response(stream).arrayBuffer());
    });
  }
} finally {
  try {
    await client.delete(key, { signal: signal() });
  } finally {
    for (const resource of resources.reverse()) resource[Symbol.dispose]();
  }
}
