import { it } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { openLzip, readLzip, readLzipBuffered, writeLzip } from "../src/archive/lzip/mod.ts";
import { createByteSource } from "../src/source.ts";

const combined = Uint8Array.from(
  readFileSync(new URL("../crates/core/tests/fixtures/lzip/concatenated.lz", import.meta.url)),
);
const empty = Uint8Array.from(readFileSync(new URL("../crates/core/tests/fixtures/lzip/empty.lz", import.meta.url)));
const member = combined.subarray(0, 60);
const first = new TextEncoder().encode("Lzip independent fixture\n");
const second = new TextEncoder().encode("Second member with a distinct dictionary code.\n");

it("returns only a complete independently decoded member", async () => {
  deepEqual(await readLzip(createByteSource(member)), first);
  await rejects(readLzip(createByteSource(member), { maxOutputBytes: 24 }), /output policy/u);
  await rejects(readLzip(createByteSource(member), { maxSourceBytes: member.length - 1 }), /limit/u);
});

it("verifies buffered members with the portable decoder", async () => {
  deepEqual(await readLzipBuffered(combined.subarray(60)), second);
  deepEqual(await readLzipBuffered(empty, { maxOutputBytes: 0 }), new Uint8Array());
  await rejects(readLzipBuffered(member, { maxOutputBytes: 24 }), /output policy/u);
  await rejects(readLzipBuffered(combined), /member extent/u);
});

it("rejects corrupt trailers and bytes beyond the member extent", async () => {
  const corrupt = member.slice();
  corrupt[corrupt.length - 20]! ^= 1;
  await rejects(readLzip(createByteSource(corrupt)), /CRC32 mismatch/u);
  await rejects(readLzip(createByteSource(combined)), /member extent/u);
});

it("indexes native-accepted concatenated members and reads only the selected payload", async () => {
  const source = createByteSource(combined);
  const reads: number[] = [];
  const archive = await openLzip({
    ...source,
    read(offset, length, options) {
      reads.push(offset);
      return source.read(offset, length, options);
    },
  });
  deepEqual(archive.members, [
    { offset: 0, packedBytes: member.length, decodedBytes: 25n },
    { offset: member.length, packedBytes: 81, decodedBytes: 47n },
  ]);
  deepEqual(reads, [combined.length - 20, member.length, member.length - 20, 0]);
  const opened = reads.length;
  deepEqual(await archive.read(1), second);
  equal(reads.slice(opened).every((offset) => offset >= member.length), true);
  await rejects(archive.read(2), /out of range/u);
  await rejects(openLzip(source, { maxRequests: 3 }), /Request limit/u);
  const trailing = new Uint8Array(combined.length + 1);
  trailing.set(combined);
  trailing[combined.length] = 1;
  await rejects(openLzip(createByteSource(trailing)), /extent/u);
});

it("accepts the empty member on its own and in a sequence like XZ Utils", async () => {
  deepEqual(await readLzip(createByteSource(empty)), new Uint8Array());
  const file = new Uint8Array(empty.length + combined.length);
  file.set(empty);
  file.set(combined, empty.length);
  const archive = await openLzip(createByteSource(file));
  deepEqual(archive.members.map(({ decodedBytes }) => decodedBytes), [0n, 25n, 47n]);
  deepEqual(await archive.read(0), new Uint8Array());
  deepEqual(await archive.read(2), second);
});

it("writes owned, independently readable members and stops fetching when the cursor closes", async () => {
  const reads: [offset: number, length: number][] = [];
  const plain = new TextEncoder().encode("abababababababxyz!");
  const source = {
    size: plain.length,
    stability: "caller" as const,
    async read(offset: number, length: number) {
      reads.push([offset, length]);
      return plain.subarray(offset, offset + length);
    },
  };
  const members = await Array.fromAsync(writeLzip(source, { memberBytes: 8 }));
  deepEqual(reads, [[0, 8], [8, 8], [16, 2]]);
  const index = await openLzip(createByteSource(new Uint8Array(await new Blob(members).arrayBuffer())));
  for (const [member, [offset, length]] of reads.entries()) {
    deepEqual(await index.read(member), plain.subarray(offset, offset + length));
  }
  reads.length = 0;
  const cursor = writeLzip(source, { memberBytes: 8 });
  await cursor.next();
  await cursor.return();
  deepEqual(reads, [[0, 8]]);
});

it("admits exact output budgets and refuses a member before publishing partial bytes", async () => {
  const source = createByteSource(first);
  const [member] = await Array.fromAsync(writeLzip(source));
  deepEqual(await Array.fromAsync(writeLzip(source, { maxOutputBytes: member!.length })), [member]);
  await rejects(writeLzip(source, { maxOutputBytes: member!.length - 1 }).next(), /output limit/u);
  await rejects(writeLzip(source, { maxRequests: 0 }).next(), /write policy/u);
  await rejects(writeLzip(source, { memberBytes: 0 }).next(), RangeError);
  const [blank] = await Array.fromAsync(writeLzip(createByteSource(new Uint8Array()), { maxOutputBytes: 36 }));
  equal(blank?.length, 36);
  deepEqual(await readLzip(createByteSource(blank!)), new Uint8Array());
});

it("aborts a pending member read even when the borrowed source ignores its signal", async () => {
  const controller = new AbortController();
  const reading = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Uint8Array>();
  const cursor = writeLzip({
    size: first.length,
    stability: "immutable",
    read() {
      reading.resolve();
      return pending.promise;
    },
  }, { signal: controller.signal });
  const member = cursor.next();
  await reading.promise;
  const reason = new Error("stop Lzip");
  controller.abort(reason);
  await rejects(member, (failure) => failure === reason);
  pending.resolve(first);
  equal((await cursor.next()).done, true);
});
