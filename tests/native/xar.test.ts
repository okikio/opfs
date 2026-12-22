import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import { describe, it } from "node:test";
import { openWasm, wasmDeliveries, wasmVariants } from "#harness/native.ts";
import { createByteSource } from "#src/source.ts";
import {
  xarAttributeEquivalence,
  xarEquivalence,
  xarHardlinkEquivalence,
  xarIndexEquivalence,
} from "#tests/native/xar.ts";

describe("XAR Wasm reads", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`reads verified members using ${delivery} ${variant} packaging`, async () => {
        using native = await openWasm(delivery, variant);
        await xarIndexEquivalence(native.indexXar);
        await xarEquivalence(native.readXar);
      });
    }
  }
});

describe("XAR Wasm positional batches", () => {
  for (const delivery of wasmDeliveries) {
    for (const variant of wasmVariants) {
      it(`reads verified XAR hardlinks using ${delivery} ${variant}`, async () => {
        using native = await openWasm(delivery, variant);
        await xarHardlinkEquivalence(
          native.indexXar,
          native.readXar,
          (archive, items) => native.readXarBatchAt(createByteSource(archive), items),
        );
      });
      it(`reads sparse verified batches using ${delivery} ${variant}`, async () => {
        using native = await openWasm(delivery, variant);
        await xarAttributeEquivalence(
          native.readXar,
          (archive, items) => native.readXarBatchAt(createByteSource(archive), items),
        );
        const folder = new URL("../../crates/core/tests/fixtures/xar/", import.meta.url);
        const prefix = await readFile(new URL("sparse-prefix.xar", folder));
        const member = prefix.length + 2 ** 32 + 123;
        const calls: [number, number][] = [];
        const source = {
          size: member + 65553,
          stability: "caller" as const,
          read(offset: number, length: number) {
            calls.push([offset, length]);
            if (offset < prefix.length) return Promise.resolve(prefix.subarray(offset, offset + length));
            expect(offset).toBeGreaterThanOrEqual(member);
            expect(length).toBeLessThanOrEqual(65536);
            return Promise.resolve(new Uint8Array(length).fill(offset === member + 8 ? 65 : 66));
          },
        };
        const first = { path: "sparse", offset: 8, length: 4 };
        const second = { path: "sparse", offset: 4, length: 1 };
        const metadata = [[0, 28], [28, prefix.length - 28]];
        const previews = await native.readXarBatchAt(source, [first, second]);
        expect(previews.map(({ bytes }) => bytes)).toEqual([Uint8Array.of(65, 65, 65, 65), Uint8Array.of(66)]);
        expect(calls).toEqual([...metadata, [member + 8, 4], [member + 4, 1]]);
        calls.length = 0;
        await expect(native.readXarBatchAt(source, [first, { ...second, offset: 65553 }])).rejects.toThrow();
        expect(calls).toEqual(metadata);

        const controller = new AbortController();
        const stopped = new Error("cancelled");
        const pending = native.readXarBatchAt(
          {
            ...source,
            async read(offset, length) {
              if (offset >= member) controller.abort(stopped);
              return await source.read(offset, length);
            },
          },
          [first, second],
          { signal: controller.signal },
        );
        await expect(pending).rejects.toBe(stopped);
        expect((await native.readXarBatchAt(source, [second]))[0]!.bytes).toEqual(Uint8Array.of(66));

        const archive = await readFile(new URL("libarchive-xz-sha1.xar", folder));
        const items = [
          { path: "hello.txt", offset: 9, length: 7 },
          { path: "nested/data.bin", offset: 254, length: 5 },
        ];
        const compressed = await native.readXarBatchAt(createByteSource(archive), items);
        expect(compressed).toEqual(
          items.map(({ path, offset, length }) => native.readXar(archive, path, offset, length)),
        );
        const damaged = Uint8Array.from(archive);
        const heap = native.indexXar(archive).heapOffset;
        damaged[heap] = damaged[heap]! ^ 1;
        await expect(native.readXarBatchAt(createByteSource(damaged), items)).rejects.toThrow("checksum did not match");
      });
    }
  }
});
