import { it } from "node:test";
import { deepEqual, rejects } from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import { readSnappy } from "../src/archive/snappy.ts";
import { createByteSource } from "../src/source.ts";

const identifier = Buffer.from("ff060000734e61507059", "hex");
// libsnappy 1.2.2 snappy_compress over 256 repetitions of the four ASCII bytes opfs.
const packed = Buffer.from(
  "80080c6f706673fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400fe0400ee0400",
  "hex",
);
const original = Buffer.from("opfs".repeat(256));

it("checks a complete independently compressed block and skips reserved padding", async () => {
  const header = Buffer.alloc(8);
  header.writeUIntLE(packed.length + 4, 1, 3);
  header.writeUInt32LE(0x5305ce17, 4);
  const bytes = Buffer.concat([identifier, Buffer.from([0xfe, 1, 0, 0, 0]), header, packed]);
  const blocks = [];
  for await (const chunk of readSnappy(createByteSource(bytes))) blocks.push(chunk);
  deepEqual(Buffer.concat(blocks), original);
  bytes[bytes.length - packed.length - 1]! ^= 1;
  await rejects(readSnappy(createByteSource(bytes)).next(), /CRC32C/u);
});

it("checks a stored block using the standard CRC32C check string", async () => {
  // CRC32C("123456789") = e3069283, then rotate and add the Snappy mask.
  const stored = Buffer.from("010d0000e5b08ac7313233343536373839", "hex");
  const frame = Buffer.concat([identifier, stored]);
  const output = await readSnappy(createByteSource(frame)).next();
  deepEqual(output.value, new Uint8Array(Buffer.from("123456789")));
  await rejects(readSnappy(createByteSource(frame), { maxOutputBytes: 8 }).next(), /limit/iu);
  await rejects(readSnappy(createByteSource(frame.subarray(0, -1))).next(), /Truncated/u);
});

it("matches the Cargo fixture across compressed, stored and empty chunks", async () => {
  const wire = await readFile(new URL("../crates/core/tests/fixtures/snappy/libsnappy.sz", import.meta.url));
  const source = createByteSource(wire);
  const chunks = readSnappy(source, { maxDecodedBytes: 65545, maxOutputBytes: 65545 });
  deepEqual((await chunks.next()).value, new TextEncoder().encode("opfs".repeat(16384)));
  deepEqual((await chunks.next()).value, new TextEncoder().encode("123456789"));
  deepEqual((await chunks.next()).value, new Uint8Array());
  deepEqual((await chunks.next()).done, true);

  const corrupted = new Uint8Array(wire);
  corrupted[3119] = corrupted[3119]! ^ 1;
  const interrupted = readSnappy(createByteSource(corrupted));
  deepEqual((await interrupted.next()).value?.length, 65536);
  await rejects(interrupted.next(), /CRC32C/u);
});
