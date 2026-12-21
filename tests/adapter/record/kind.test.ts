import { describe, it } from "node:test";
import { expect } from "@std/expect";

import { createFileSystem } from "../../../mod.ts";
import { createRecordAdapter } from "../../../src/adapter/record.ts";
import { Db0Backend, type Db0Database, type Db0Statement } from "../../../src/backend/db0/driver.ts";
import { defineRecordDriver } from "../../../src/driver/record.ts";
import type { RecordDriver } from "../../../src/driver/record.ts";
import { withReleases } from "../../harness/close.ts";

/** SQL connector input is independently authored, not a candidate round-trip. */
function row(overrides: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return {
    path: "/value",
    parent: "/",
    name: "value",
    kind: "file",
    data: "",
    size: 0,
    lastModified: 7,
    mediaType: "",
    ...overrides,
  };
}

/** Adapter's common row conversion, isolated from SQL grammar tests. */
function driver(value: Record<string, unknown>): RecordDriver {
  const converted = {
    ...value,
    parent_path: value.parent,
    last_modified: value.lastModified,
    media_type: value.mediaType,
  };
  const statement: Db0Statement = {
    get: () => Promise.resolve(converted),
    all: () => Promise.resolve([converted]),
    run: () => Promise.resolve({ success: true }),
  };
  const database: Db0Database = { dialect: "sqlite", prepare: () => statement };
  return defineRecordDriver(new Db0Backend(database, statement, statement, statement, statement, false), {
    name: "db0-admission",
  });
}

describe("SQL record discriminator and required fields", () => {
  for (
    const [field, invalid] of [
      ["kind", "unknown"],
      ["kind", "File"],
      ["kind", "directory "],
      ["kind", null],
      ["kind", undefined],
      ["kind", 0],
      ["kind", false],
      ["kind", {}],
      ["data", null],
      ["data", undefined],
      ["mediaType", null],
      ["mediaType", undefined],
    ] as const
  ) {
    it(`db0 refuses ${field} ${typeof invalid}:${String(invalid)} before publishing file metadata`, async () =>
      await withReleases(async (releases) => {
        const input = row({ [field]: invalid });
        const saved = structuredClone(input);
        const source = driver(input);
        await expect(source.get("/value")).rejects.toThrow();
        await expect(Array.fromAsync(source.list("/"))).rejects.toThrow();
        const fs = createFileSystem(createRecordAdapter(source));
        releases.push(() => fs.close());
        await expect(fs.stat("/value")).rejects.toMatchObject({ cause: expect.any(Error) });
        expect(input).toEqual(saved);
      }));
  }

  it(`db0 retains genuine empty files and nullable directory columns`, async () => {
    const file = driver(row({}));
    const expectedFile = { version: 1, ...row({}) };
    expect(await file.get("/value")).toEqual(expectedFile);
    const expectedMetadata = {
      version: 1,
      path: "/value",
      parent: "/",
      name: "value",
      kind: "file",
      size: 0,
      lastModified: 7,
      mediaType: "",
    };
    expect(await Array.fromAsync(file.list("/"))).toEqual([expectedMetadata]);
    const directory = driver(row({ kind: "directory", data: null, mediaType: null }));
    const expectedDirectory = {
      version: 1,
      path: "/value",
      parent: "/",
      name: "value",
      kind: "directory",
      lastModified: 7,
    };
    expect(await directory.get("/value")).toEqual(expectedDirectory);
    expect(await Array.fromAsync(directory.list("/"))).toEqual([expectedDirectory]);
  });
});
