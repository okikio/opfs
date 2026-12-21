import { readFile } from "node:fs/promises";
import { bench, do_not_optimize } from "mitata";
import { openXz } from "../../src/archive/xz/mod.ts";
import { createWasmNative } from "../../src/native/wasm.ts";
import { createByteSource } from "../../src/source.ts";
import { fixture, selected } from "../../tests/native/xz.ts";
import { expectBytes, report } from "../harness/result.ts";

const source = await fixture();
const oracle = selected();
const range = { offset: 4000, length: 4600 };
const portableRead = async () => {
  const archive = await openXz(createByteSource(source));
  return (await archive.read(range)).bytes;
};
expectBytes(await portableRead(), oracle, "xz/range/typescript");
bench("XZ 4600B across three blocks · TypeScript open and indexed read", async () => {
  do_not_optimize(await portableRead());
});

for (const [variant, file] of [["scalar", "opfs.wasm"], ["SIMD", "opfs-simd.wasm"]] as const) {
  const native = await createWasmNative(await readFile(new URL(`../../src/native/${file}`, import.meta.url)));
  const read = () => native.readXz(source, range.offset, range.length);
  expectBytes(read(), oracle, `xz/range/wasm-${variant}`);
  bench(`XZ 4600B across three blocks · Wasm ${variant} buffered open and read`, () => {
    do_not_optimize(read());
  });
}
await report();
