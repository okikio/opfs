/** Reciprocal interoperability check. External consumers see the writer's complete bytes. */
import { Buffer } from "node:buffer";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBzipEncoder } from "#src/codec/bzip/mod.ts";
import { createByteSource } from "#src/source.ts";
import { command, equal } from "../codec.ts";
import fixture from "./independent.json" with { type: "json" };

const cases = fixture.fixtures.filter(({ name }) =>
  ["empty", "binary", "multiblock", "long-run", "run-boundaries"].includes(name)
).map(({ name, body }) => ({ name, plain: Buffer.from(body, "base64") }));
cases.push({
  name: "largest-raw-block-run-expansion",
  plain: Buffer.from(Uint8Array.from({ length: 65537 }, (_, index) => (index >>> 2) & 255)),
});
const root = mkdtempSync(join(tmpdir(), "opfs-bzip-write-"));
try {
  for (const { name, plain } of cases) {
    const encoder = createBzipEncoder(createByteSource(plain), { outputChunkBytes: 31 });
    const packed = new Uint8Array(await new Response(encoder.stream).arrayBuffer());
    const receipt = await encoder.finished;
    const path = join(root, name + ".bz2");
    writeFileSync(path, packed);
    equal(command("bzip2", ["-d", "-c"], packed), plain, name + " bzip2");
    equal(command("7zz", ["x", "-so", path]), plain, name + " 7-Zip");
    console.log(name, plain.length, packed.length, receipt.blocks, "bzip2 and 7-Zip byte match");
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
