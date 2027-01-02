/** Verify COPY output using the independent 7-Zip executable in the archive interop lane. @module */
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "node:process";
import { it } from "node:test";
import { expect } from "@std/expect";
import { writeSeven } from "#src/archive/seven/write.ts";
import { openSevenReplacement } from "#src/archive/seven/replace.ts";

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

it("preserves independently archived inline metadata and untouched file bytes", async () => {
  const executable = env.OPFS_SEVEN ?? "7zz";
  const root = await mkdtemp(join(tmpdir(), "opfs-seven-metadata-"));
  try {
    const original = join(root, "origin.7z");
    const result = join(root, "result.7z");
    const create = (args: string[]) => {
      const outcome = spawnSync(executable, args, { cwd: root, encoding: "utf8", timeout: 10_000 });
      expect(outcome.status, outcome.error?.message ?? outcome.stderr).toBe(0);
      return outcome.stdout;
    };
    await writeFile(join(root, "note.txt"), "before");
    await writeFile(join(root, "other.txt"), "untouched");
    create(["a", "-t7z", "-mx=0", "-mhc=off", "-mtc=on", "-mta=on", original, "note.txt", "other.txt"]);
    const previous = await openSevenReplacement(await readFile(original), "note.txt", 65536);
    await writeFile(result, await previous.replace(new TextEncoder().encode("after replacement")));
    const metadata = (path: string) =>
      create(["l", "-slt", path]).split(/\r?\n/u).filter((line) =>
        /^(?:Path = (?:note|other)\.txt$|(?:Created|Accessed|Modified|Attributes) = )/u.test(line)
      );
    const recorded = metadata(original);
    expect(recorded.some((line) => line.startsWith("Modified = "))).toBe(true);
    expect(recorded.some((line) => line.startsWith("Attributes = "))).toBe(true);
    expect(metadata(result)).toEqual(recorded);
    expect(create(["x", "-so", result, "note.txt"])).toBe("after replacement");
    expect(create(["x", "-so", result, "other.txt"])).toBe("untouched");
    const emptied = join(root, "empty.7z");
    const edit = await openSevenReplacement(await readFile(result), "note.txt", 65536);
    await writeFile(emptied, await edit.replace(new Uint8Array()));
    expect(metadata(emptied)).toEqual(recorded);
    expect(create(["x", "-so", emptied, "note.txt"])).toBe("");
    expect(create(["x", "-so", emptied, "other.txt"])).toBe("untouched");

    const reopened = await openSevenReplacement(await readFile(emptied), "note.txt", 65536);
    const restored = join(root, "restored.7z");
    await writeFile(restored, await reopened.replace(new TextEncoder().encode("restored")));
    expect(metadata(restored)).toEqual(recorded);
    expect(create(["x", "-so", restored, "note.txt"])).toBe("restored");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
