import { it } from "node:test";
import { deepEqual, equal, rejects } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { openLzip, readLzip } from "../src/archive/lzip.ts";
import { createByteSource } from "../src/source.ts";

// Raw LZMA from XZ Utils 5.8.4. The authored envelope was decoded by xz --format=lzip.
const member = Buffer.from(
  "4c5a4950010c00261e8927311b3dc8866407db2e1d5f1037487e92e695111d8017204dfffe8720009b40f87219000000000000003c00000000000000",
  "hex",
);

it("returns only a complete independently decoded member", async () => {
  deepEqual(await readLzip(createByteSource(member)), new TextEncoder().encode("Lzip independent fixture\n"));
  await rejects(readLzip(createByteSource(member), { maxOutputBytes: 24 }), /output policy/u);
  await rejects(readLzip(createByteSource(member), { maxSourceBytes: member.length - 1 }), /limit/u);
});

it("rejects corrupt trailers and bytes beyond the member extent", async () => {
  const corrupt = Buffer.from(member);
  corrupt[corrupt.length - 20]! ^= 1;
  await rejects(readLzip(createByteSource(corrupt)), /CRC32 mismatch/u);
  await rejects(readLzip(createByteSource(Buffer.concat([member, member]))), /member extent/u);
});

it("indexes native-accepted concatenated members and reads only the selected payload", async () => {
  // XZ Utils 5.8.4 reads the two concatenated envelopes as two identical plaintexts.
  const source = createByteSource(Buffer.concat([member, member]));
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
    { offset: member.length, packedBytes: member.length, decodedBytes: 25n },
  ]);
  deepEqual(reads, [member.length * 2 - 20, member.length, member.length - 20, 0]);
  const opened = reads.length;
  deepEqual(await archive.read(1), new TextEncoder().encode("Lzip independent fixture\n"));
  equal(reads.slice(opened).every((offset) => offset >= member.length), true);
  await rejects(archive.read(2), /out of range/u);
  await rejects(openLzip(source, { maxRequests: 3 }), /Request limit/u);
  await rejects(openLzip(createByteSource(Buffer.concat([member, member, Buffer.of(1)]))), /extent/u);
});
