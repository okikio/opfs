/** Verify COPY output using the independent 7-Zip executable in the archive interop lane. @module */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { it } from "node:test";
import { expect } from "@std/expect";
import { writeSeven } from "#src/archive/seven/write.ts";

it("7-Zip reads the bytes written by OPFS", async () => {
  const executable = env.OPFS_SEVEN ?? "7zz";
  const root = await mkdtemp(join(tmpdir(), "opfs-seven-"));
  try {
    const sample = Uint8Array.from({ length: 16387 }, (_, at) => at & 255);
    const filename = join(root, "copy.7z");
    await writeFile(
      filename,
      writeSeven([
        { name: "cabinet", kind: "directory" },
        { name: "cabinet/data.bin", bytes: sample },
        { name: "empty", bytes: new Uint8Array() },
      ]),
    );
    const verify = spawnSync(executable, ["t", filename], { timeout: 10_000 });
    expect(verify.status, verify.error?.message ?? verify.stderr.toString()).toBe(0);
    const extracted = spawnSync(executable, ["x", "-so", filename, "cabinet/data.bin"], { timeout: 10_000 });
    expect(extracted.status, extracted.error?.message ?? extracted.stderr.toString()).toBe(0);
    expect(new Uint8Array(extracted.stdout)).toEqual(sample);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
