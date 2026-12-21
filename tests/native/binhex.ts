/** Run the same independently produced buffered fork cases against each foreign adapter. @module */
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { BinHexRead } from "#src/native/binhex.ts";

const fixture = (name: string) => readFile(new URL(`../../crates/core/tests/fixtures/binhex/${name}`, import.meta.url));

/** Compare selected output bytes, integrity boundaries and terminal padding. */
export async function binHexEquivalence(read: BinHexRead): Promise<void> {
  const [archive, expectedData, expectedResource, badCrc, perl] = await Promise.all([
    fixture("runs.hqx"),
    fixture("runs.data"),
    fixture("runs.resource"),
    fixture("resource-crc.hqx"),
    fixture("rsrc.hqx"),
  ]);
  const data = read(archive, "data", 7, 501);
  expect([...data.bytes]).toEqual([...expectedData.subarray(7, 508)]);
  expect(data.terminalPadding).toBe(null);
  expect(data.dataVerified).toBe(true);
  expect(data.resourceVerified).toBe(false);
  expect(read(archive, "data", 7, 501, { verify: false }).dataVerified).toBe(false);
  const resource = read(archive, "resource", 11, 499);
  expect([...resource.bytes]).toEqual([...expectedResource.subarray(11, 510)]);
  expect(resource.terminalPadding).toBe(0);
  expect(resource.resourceVerified).toBe(true);
  const prefix = read(badCrc, "resource", 0, 1, { verify: false });
  expect(prefix.dataVerified).toBe(true);
  expect(prefix.resourceVerified).toBe(false);
  expect(prefix.terminalPadding).toBe(null);
  const emptyPrefix = read(badCrc, "resource", 0, 0, { verify: false });
  expect(emptyPrefix.dataVerified).toBe(false);
  expect(emptyPrefix.resourceVerified).toBe(false);
  expect(() => read(badCrc, "resource", 0, 1)).toThrow("CRC did not match");
  expect(() => read(archive, "data", 0xffffffff, 2)).toThrow(RangeError);
  expect(() => read(perl, "resource", 0, 9)).toThrow("framing");
  const padded = read(perl, "resource", 0, 9, { perlPadding: true });
  expect(new TextDecoder().decode(padded.bytes)).toBe("123456789");
  expect(padded.terminalPadding).toBe(2);
}
