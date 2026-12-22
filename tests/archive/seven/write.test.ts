import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { writeSeven } from "#src/archive/seven/write.ts";
import { openSeven } from "#src/archive/seven/mod.ts";
import { createByteSource } from "#src/source.ts";

describe("7z COPY writer", () => {
  it("preserves empty files, explicit directories, Unicode paths, and independent packed files", async () => {
    const first = Uint8Array.from({ length: 129 }, (_, index) => index);
    const second = Uint8Array.from({ length: 16384 }, (_, index) => 255 - (index & 255));
    const entries = [
      { name: "folder/👋.bin", bytes: first },
      { name: "folder", kind: "directory" },
      { name: "folder/empty", bytes: new Uint8Array() },
      { name: "second", bytes: second },
      { name: "empty-directory", kind: "directory" },
    ] as const;
    const bytes = writeSeven(entries);
    expect(writeSeven(entries, { maxArchiveBytes: bytes.length })).toEqual(bytes);
    expect(() => writeSeven(entries, { maxArchiveBytes: bytes.length - 1 })).toThrow("limit");
    first.fill(0);
    const archive = await openSeven(createByteSource(bytes));
    expect(archive.entries.map(({ name, kind, size }) => [name, kind, size])).toEqual([
      ["folder/👋.bin", "file", 129],
      ["folder", "directory", 0],
      ["folder/empty", "file", 0],
      ["second", "file", 16384],
      ["empty-directory", "directory", 0],
    ]);
    expect(archive.packs.map(({ size }) => size)).toEqual([129, 16384]);
    expect(archive.folders.map(({ coders }) => coders[0]?.method)).toEqual(["00", "00"]);
    const firstRead = await archive.read(0);
    expect(firstRead.integrity).toBe("crc32-verified");
    expect(firstRead.bytes).toEqual(Uint8Array.from({ length: 129 }, (_, index) => index));
    expect((await archive.read(2)).bytes).toEqual(new Uint8Array());
    expect((await archive.read(3)).bytes).toEqual(second);
  });

  it("supports an empty archive and refuses unsafe or conflicting paths", async () => {
    expect((await openSeven(createByteSource(writeSeven([])))).entries).toEqual([]);
    for (const name of ["", "/root", "../escape", "a//b", "a\\b", "a\u0000b", "\ud800"]) {
      expect(() => writeSeven([{ name, bytes: new Uint8Array() }])).toThrow(TypeError);
    }
    const a = { name: "a", bytes: new Uint8Array() };
    const b = { name: "a/b", bytes: new Uint8Array() };
    expect(() => writeSeven([a, a])).toThrow("collides");
    expect(() => writeSeven([a, b])).toThrow("parent");
    expect(() => writeSeven([b, a])).toThrow("collides");
    expect(() => writeSeven([a], { maxEntries: 0 })).toThrow("limit");
    expect(() => writeSeven([a], { maxHeaderBytes: 3 })).toThrow("limit");
  });
});
