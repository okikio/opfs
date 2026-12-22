/** Verify emitted Lzip members with the independent XZ Utils reader. */
import { deepEqual, equal } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import { openLzip, writeLzip } from "#src/archive/lzip/mod.ts";
import { createByteSource } from "#src/source.ts";
import { readFile } from "node:fs/promises";
import { randomBytes } from "#tests/fixtures/codec.ts";

/** Compare exact plaintext and require the external process to finish successfully. */
function verify(wire: Uint8Array, expected: Uint8Array): void {
  const result = spawnSync("xz", ["--format=lzip", "--decompress", "--stdout"], {
    input: wire,
    timeout: 10_000,
    maxBuffer: 512 * 1024,
  });
  equal(result.error, undefined);
  equal(result.status, 0, result.stderr.toString());
  deepEqual(new Uint8Array(result.stdout), expected);
}

it("XZ Utils reads empty, literal, match, and concatenated Lzip members", async () => {
  const empty = new Uint8Array();
  const [emptyWire] = await Array.fromAsync(writeLzip(createByteSource(empty)));
  verify(emptyWire!, empty);
  for (const length of [1, 2, 3, 4, 273, 274, 4097]) {
    const plain = randomBytes(length, 1029);
    const [wire] = await Array.fromAsync(writeLzip(createByteSource(plain)));
    verify(wire!, new Uint8Array(plain));
  }

  const memberBytes = 65536;
  const mixed = new Uint8Array(memberBytes * 2 + 3);
  mixed.set(randomBytes(memberBytes, 1091));
  const repeated = new TextEncoder().encode("same-key\n".repeat(7282)).subarray(0, memberBytes);
  mixed.set(repeated, memberBytes);
  mixed.set([0, 128, 255], memberBytes * 2);
  const members = await Array.fromAsync(writeLzip(createByteSource(mixed), { memberBytes }));
  equal(members.length, 3);
  // Prove this workload used matches rather than merely representing the source as literals.
  equal(members[1]!.length < memberBytes / 4, true);
  for (const [index, member] of members.entries()) {
    verify(member, mixed.subarray(index * memberBytes, (index + 1) * memberBytes));
  }
  verify(new Uint8Array(await new Blob(members).arrayBuffer()), mixed);

  // Keep the second instance of the prefix more than 32 KiB from the first.
  // Compression here must use a long distance, not a short repeated string.
  const distant = new Uint8Array(49152 + 4096);
  distant.set(randomBytes(49152, 3089));
  distant.set(distant.subarray(0, 4096), 49152);
  const [far] = await Array.fromAsync(writeLzip(createByteSource(distant)));
  equal(far!.length < distant.length - 1024, true);
  verify(far!, distant);
});

it("preserves the exact archive members shared by the Rust and TypeScript writers", async () => {
  const reference = new Uint8Array(
    await readFile(new URL("../../../crates/core/tests/fixtures/lzip/writer.lz", import.meta.url)),
  );
  const parsed = await openLzip(createByteSource(reference));
  equal(parsed.members.length, 3);
  // XZ supplies the plaintext rather than using OPFS's reader as the writer oracle.
  const decoded = spawnSync("xz", ["--format=lzip", "--decompress", "--stdout"], {
    input: reference,
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  });
  equal(decoded.status, 0, decoded.stderr.toString());
  let offset = 0;
  for (const member of parsed.members) {
    const end = offset + Number(member.decodedBytes);
    const [encoded] = await Array.fromAsync(writeLzip(createByteSource(decoded.stdout.subarray(offset, end))));
    deepEqual(encoded, reference.subarray(member.offset, member.offset + member.packedBytes));
    offset = end;
  }
  equal(offset, decoded.stdout.length);
});
