/** Measure full ZIP method-8 reads and late previews against the same independent input. @module */
import { bench, do_not_optimize } from "mitata";
import { type BenchState, report } from "#bench/harness/result.ts";
import type { ZipReadOptionsType } from "#src/archive/zip/types.ts";
import { openZip } from "#src/archive/zip/mod.ts";
import { createByteSource } from "#src/source.ts";
import { zipDeflated, zipFixture } from "#tests/harness/zip.ts";

const bytes = Uint8Array.from({ length: 1024 * 1024 }, (_, index) => (index % 29003) * 23 % 251);
const source = createByteSource(zipFixture([zipDeflated("data.bin", bytes)]));
const codec = typeof globalThis.DecompressionStream === "function" ? "host" : "portable";

bench(
  `ZIP method-8 ${codec} $selection`,
  async function* (state: BenchState<{ selection: "complete" | "late preview" }>) {
    const archive = await openZip(source, {
      maxDecodedBytes: 64 * 1024 ** 3,
      maxOutputBytes: 16 * 1024 ** 3,
      maxRequests: 1_000_000,
    });
    const id = archive.entries[0]!.id;
    const options: ZipReadOptionsType = {
      ...(state.get("selection") === "complete" ? {} : { offset: 65537, length: 32 }),
      ...(codec === "host" ? { inflate: () => new DecompressionStream("deflate-raw") } : {}),
    };
    yield async () => do_not_optimize(await archive.read(id, options));
  },
).args("selection", ["complete", "late preview"]);

await report();
