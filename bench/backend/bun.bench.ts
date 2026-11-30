/// <reference types="@types/bun" />
import { bench, do_not_optimize } from "mitata";
import { expectBytes, finish, payload as createPayload, report } from "../harness/result.ts";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createFileSystem } from "../../mod.ts";
import { createBunAdapter } from "../../src/backend/bun/adapter.ts";

/** Minimal Bun file surface used by this benchmark without ambient Bun declarations. */
interface BunBenchFileType extends Blob {
  /** Materializes the file bytes for the direct runtime read baseline. */
  bytes(): Promise<Uint8Array<ArrayBuffer>>;
}

/** Bun runtime operations measured by the direct filesystem baseline. */
interface BunBenchRuntimeType {
  /** Opens one lazy Bun file for a host path. */
  file(path: string): BunBenchFileType;
  /** Replaces one host file with supported Bun input. */
  write(path: string, data: Blob | Response | ArrayBufferView | ArrayBuffer | string): Promise<number>;
}

/** Resolves Bun lazily so Deno can type-check the benchmark source. */
function getBun() {
  const runtime = Reflect.get(globalThis, "Bun");
  if (runtime === undefined || typeof runtime.file !== "function" || typeof runtime.write !== "function") {
    throw new TypeError("Bun benchmark requires the Bun runtime.");
  }
  return runtime;
}

/** Bun runtime under test. */
const bun = getBun();

/** Temporary benchmark root that keeps raw, adapter, and facade data isolated. */
const root = await mkdtemp(join(tmpdir(), "okikio-opfs-bench-"));
/** Register acquired resources before any fallible setup or oracle. */
const cleanups: Array<() => void | Promise<void>> = [() => rm(root, { recursive: true, force: true })];
let failed = false;
let primary: unknown;
try {
  /** Host directory used by the direct runtime filesystem baseline. */
  const rawRoot = join(root, "raw");
  /** Host directory used by direct adapter operations. */
  const adapterRoot = join(root, "adapter");
  /** Host directory used by the facade with coordination disabled. */
  const noneRoot = join(root, "none");
  /** Host directory used by the facade with local coordination enabled. */
  const localRoot = join(root, "local");
  await Promise.all([rawRoot, adapterRoot, noneRoot, localRoot].map((path) => mkdir(path, { recursive: true })));

  /** Fixed-size payload shared by every benchmark path so byte volume stays comparable. */
  const payload = createPayload(64 * 1024);
  /** Concrete host path used by the direct filesystem baseline. */
  const rawPath = join(rawRoot, "bench.bin");
  /** Direct runtime adapter measured without the filesystem facade. */
  const adapter = createBunAdapter({ root: adapterRoot });
  /** Filesystem facade measured with coordination disabled. */
  const none = createFileSystem(createBunAdapter({ root: noneRoot }), { coordination: "none", metrics: "none" });
  cleanups.push(() => none.close());
  /** Filesystem facade measured with same-realm local coordination. */
  const local = createFileSystem(createBunAdapter({ root: localRoot }), { coordination: "local", metrics: "none" });
  cleanups.push(() => local.close());

  /** Exact content is checked outside the timed callbacks. */
  await bun.write(rawPath, payload);
  expectBytes(await bun.file(rawPath).bytes(), payload, "bun/raw");
  await adapter.writeFile("/bench.bin", payload, { mode: "replace" });
  expectBytes(await adapter.readFile("/bench.bin"), payload, "bun/adapter");
  await none.writeFile("/bench.bin", payload);
  expectBytes(await none.readFile("/bench.bin"), payload, "bun/none");
  await local.writeFile("/bench.bin", payload);
  expectBytes(await local.readFile("/bench.bin"), payload, "bun/local");

  bench("bun/raw file: 64 KiB replace + read", async () => {
    await bun.write(rawPath, payload);
    do_not_optimize(await bun.file(rawPath).bytes());
  });

  bench("bun/adapter: 64 KiB replace + read", async () => {
    await adapter.writeFile("/bench.bin", payload, { mode: "replace" });
    do_not_optimize(await adapter.readFile("/bench.bin"));
  });

  bench("bun/facade none: 64 KiB replace + read", async () => {
    await none.writeFile("/bench.bin", payload);
    do_not_optimize(await none.readFile("/bench.bin"));
  });

  bench("bun/facade local: 64 KiB replace + read", async () => {
    await local.writeFile("/bench.bin", payload);
    do_not_optimize(await local.readFile("/bench.bin"));
  });

  await bun.write(join(rawRoot, "source.bin"), payload);
  await adapter.writeFile("/source.bin", payload, { mode: "replace" });
  await none.writeFile("/source.bin", payload);

  bench("bun/raw node fs: 64 KiB copyFile", async () => {
    await copyFile(join(rawRoot, "source.bin"), join(rawRoot, "copy-node.bin"));
  });

  bench("bun/raw Bun.write: 64 KiB BunFile copy", async () => {
    await bun.write(join(rawRoot, "copy-bun.bin"), bun.file(join(rawRoot, "source.bin")));
  });

  bench("bun/adapter: 64 KiB native copy", async () => {
    await adapter.copy!("/source.bin", "/copy.bin", { overwrite: true });
  });

  bench("bun/facade: 64 KiB native copy", async () => {
    await none.copy("/source.bin", "/copy.bin", { overwrite: true });
  });

  await adapter.copy!("/source.bin", "/copy.bin", { overwrite: true });
  expectBytes(await adapter.readFile("/copy.bin"), payload, "native adapter copy");
  await none.copy("/source.bin", "/copy.bin", { overwrite: true });
  expectBytes(await none.readFile("/copy.bin"), payload, "native facade copy");
  await copyFile(join(rawRoot, "source.bin"), join(rawRoot, "copy-node.bin"));
  expectBytes(await bun.file(join(rawRoot, "copy-node.bin")).bytes(), payload, "Bun Node-compatible copy");
  await bun.write(join(rawRoot, "copy-bun.bin"), bun.file(join(rawRoot, "source.bin")));
  expectBytes(await bun.file(join(rawRoot, "copy-bun.bin")).bytes(), payload, "native Bun copy");

  await report();
} catch (error) {
  failed = true;
  primary = error;
  throw error;
} finally {
  await finish(cleanups, failed ? [primary] : []);
}
