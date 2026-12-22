/** Reciprocal interoperability check. External consumers see the writer's complete bytes. */
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argv } from "node:process";
import { createBzipEncoder } from "#src/codec/bzip/mod.ts";
import { createByteSource } from "#src/source.ts";
import { command, equal, randomBytes } from "../codec.ts";
import fixture from "./independent.json" with { type: "json" };

const threadedStream = argv.includes("--rust-threaded-stream");
const parallel = threadedStream || argv.includes("--rust-parallel");
const rust = parallel || argv.includes("--rust");
const runs = Buffer.from(Uint8Array.from({ length: 65537 }, (_, index) => (index >>> 2) & 255));
const cases = rust
  ? [
    { name: "empty", plain: Buffer.alloc(0) },
    { name: "run", plain: Buffer.alloc(260, 65) },
    { name: "periodic", plain: Buffer.from("abc".repeat(70_000)) },
    { name: "noise", plain: randomBytes(210000, 50519) },
  ]
  : fixture.fixtures.filter(({ name }) =>
    ["empty", "binary", "multiblock", "long-run", "run-boundaries"].includes(name)
  ).map(({ name, body }) => ({ name, plain: Buffer.from(body, "base64") }));
cases.push({ name: "largest-raw-block-run-expansion", plain: runs });

const native = new Map<string, { readonly packed: Uint8Array; readonly steps: number; readonly blocks: number }>();
if (rust) {
  const output = command("cargo", [
    "test",
    "--quiet",
    "--locked",
    "-p",
    "opfs-core",
    "--features",
    parallel ? "threads,native-simd" : "alloc",
    threadedStream
      ? "bzip_writer_parallel_stream_interop_payloads"
      : parallel
      ? "bzip_writer_parallel_interop_payloads"
      : "bzip_writer_interop_payloads",
    "--",
    "--ignored",
    "--nocapture",
  ]).toString("utf8");
  for (const match of output.matchAll(/BZIP_WRITE ([a-z-]+) (\d+) (\d+) ([0-9a-f]+)\r?$/gm)) {
    native.set(match[1]!, {
      steps: Number(match[2]),
      blocks: Number(match[3]),
      packed: Buffer.from(match[4]!, "hex"),
    });
  }
  if (native.size !== cases.length) throw new Error("Cargo did not emit the complete BZip2 writer corpus.");
}
const root = mkdtempSync(join(tmpdir(), "opfs-bzip-write-"));
try {
  for (const { name, plain } of cases) {
    const encoder = createBzipEncoder(createByteSource(plain), { outputChunkBytes: 31 });
    const packed = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
    const receipt = await encoder.finished;
    const checked = native.get(name);
    if (rust) {
      if (!checked) throw new Error("Missing Rust BZip2 writer payload: " + name);
      equal(checked.packed, packed, name + " portable writer");
      if (checked.steps !== receipt.steps || checked.blocks !== receipt.blocks) {
        throw new Error("Rust BZip2 writer receipt differs: " + name);
      }
    }
    const wire = checked?.packed ?? packed;
    const path = join(root, name + ".bz2");
    writeFileSync(path, wire);
    equal(command("bzip2", ["-d", "-c"], wire), plain, name + " bzip2");
    equal(command("7zz", ["x", "-so", path]), plain, name + " 7-Zip");
    console.log(name, plain.length, packed.length, receipt.blocks, "bzip2 and 7-Zip byte match");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
