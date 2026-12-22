/** The independent member oracle and native adapter contract. @module */
import { deepEqual, rejects, throws } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readLzipBuffered, writeLzip, writeLzipBuffered } from "#src/archive/lzip/mod.ts";
import type { Native } from "#src/native/types.ts";
import { createByteSource } from "#src/source.ts";

export async function lzipEquivalence(native: Native): Promise<void> {
  const { readLzipMember } = native;
  if (!readLzipMember) throw new TypeError("Native Lzip member decoder is missing.");
  const base = new URL("../../crates/core/tests/fixtures/lzip/", import.meta.url);
  const archive = Uint8Array.from(await readFile(new URL("concatenated.lz", base)));
  const empty = Uint8Array.from(await readFile(new URL("empty.lz", base)));
  const second = archive.subarray(60);
  const expected = new TextEncoder().encode("Second member with a distinct dictionary code.\n");
  deepEqual(await readLzipBuffered(second, { native }), expected);
  deepEqual(await readLzipBuffered(second), expected);
  deepEqual(await readLzipBuffered(empty, { native }), new Uint8Array());
  await rejects(readLzipBuffered(second, { native, maxOutputBytes: 46 }), /output policy/u);
  await rejects(readLzipBuffered(archive, { native }), /member extent/u);
  const corrupt = second.slice();
  corrupt[61] = corrupt[61]! ^ 1;
  await rejects(readLzipBuffered(corrupt, { native }), /CRC32/u);
  throws(() => readLzipMember(second, 46), /decoded size/u);
}

export async function lzipWriteEquivalence(native: Native): Promise<void> {
  const { writeLzipMember } = native;
  if (!writeLzipMember) throw new TypeError("Native Lzip member writer is missing.");
  const golden = Uint8Array.from(
    await readFile(new URL("../../crates/core/tests/fixtures/lzip/writer.lz", import.meta.url)),
  );
  const member = golden.subarray(0, 39);
  const binary = Uint8Array.of(42, 0, 128, 255, 42).subarray(1, 4);
  deepEqual(writeLzipMember(binary, 39), member);
  throws(() => writeLzipMember(binary, 38), { name: "FormatError", code: "budget-exceeded" });

  let calls = 0;
  const checked: Native = {
    ...native,
    writeLzipMember(input, capacity) {
      calls++;
      return writeLzipMember(input, capacity);
    },
  };
  const source = createByteSource(binary);
  deepEqual(await Array.fromAsync(writeLzip(source, { native: checked, maxOutputBytes: 39 })), [member]);
  await rejects(Array.fromAsync(writeLzip(source, { native: checked, maxOutputBytes: 38 })), {
    name: "FormatError",
    code: "budget-exceeded",
  });
  const [empty] = await Array.fromAsync(writeLzip(createByteSource(new Uint8Array()), { native: checked }));
  deepEqual(await readLzipBuffered(empty!), new Uint8Array());
  const two = createByteSource(Uint8Array.of(0, 128, 255, 0, 128, 255));
  const members = writeLzip(two, { native: checked, memberBytes: 3, maxOutputBytes: 77 });
  deepEqual(await members.next(), { value: member, done: false });
  await rejects(members.next(), { name: "FormatError", code: "budget-exceeded" });
  deepEqual(await members.next(), { value: undefined, done: true });
  deepEqual(calls, 5);
  deepEqual(await Array.fromAsync(writeLzip(source, { native: { backend: native.backend } })), [member]);
}

export async function lzipParallelEquivalence(native: Native): Promise<void> {
  const write = native.writeLzipParallel;
  if (!write) throw new TypeError("Native Lzip archive writer is missing.");
  const bytes = Uint8Array.of(42, 0, 128, 255, 4, 5, 6, 7, 8, 9, 10, 42).subarray(1, 11);
  const memberBytes = 3;
  const serial = await writeLzipBuffered(bytes, { memberBytes });
  const gold = await readFile(new URL("../../crates/core/tests/fixtures/lzip/writer.lz", import.meta.url));
  deepEqual(serial.subarray(0, 39), Uint8Array.from(gold.subarray(0, 39)));
  const workerCounts: number[] = [];
  const tracked: Native = {
    ...native,
    writeLzipParallel(input, limit, size, workers) {
      workerCounts.push(workers);
      return write(input, limit, size, workers);
    },
  };
  for (const workers of [1, 2, 3, 4]) {
    deepEqual(
      await writeLzipBuffered(bytes, { native: tracked, workers, memberBytes, maxOutputBytes: serial.length }),
      serial,
    );
    throws(() => write(bytes, serial.length - 1, memberBytes, workers), {
      name: "FormatError",
      code: "budget-exceeded",
    });
  }
  deepEqual(workerCounts, [1, 2, 3, 4]);
  const empty = await writeLzipBuffered(new Uint8Array(), { native });
  deepEqual(await readLzipBuffered(empty), new Uint8Array());
  throws(() => write(bytes, serial.length, memberBytes, 5), RangeError);
  throws(() => write(new Uint8Array(65_537), 1 << 23, 1, 2), { name: "FormatError", code: "budget-exceeded" });
}
