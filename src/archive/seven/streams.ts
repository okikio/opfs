/** Rebuild metadata for independent packed streams without re-encoding unchanged payloads. @module */
import { mask, writeNumber } from "./field.ts";
import type { SevenCoderType } from "./types.ts";

/** One unencrypted, single-coder folder with one file. CRC scopes stay separate. */
export interface PackedMemberType {
  readonly bytes: Uint8Array;
  readonly decoded: number;
  readonly coder: SevenCoderType;
  readonly packedCrc?: number;
  readonly folderCrc?: number;
  readonly substreamCrc?: number;
}

/** Emit pack sizes, independent folders, and the original digest scopes in file order. */
export function writeStreams(members: readonly PackedMemberType[]): Uint8Array {
  if (members.length === 0) return new Uint8Array();
  const out: number[] = [];
  const byte = (value: number) => {
    out.push(value);
  };
  const number = (value: number) => writeNumber(value, byte);
  const hex = (value: string) => {
    for (let at = 0; at < value.length; at += 2) byte(Number.parseInt(value.slice(at, at + 2), 16));
  };
  const digests = (values: readonly (number | undefined)[]) => {
    if (values.every((value) => value === undefined)) return false;
    byte(10);
    const defined = values.map((value) => value !== undefined);
    const all = defined.every(Boolean);
    byte(all ? 1 : 0);
    if (!all) { for (const flag of mask(defined)) byte(flag); }
    for (const value of values) {
      if (value !== undefined) { for (let shift = 0; shift < 32; shift += 8) byte((value >>> shift) & 255); }
    }
    return true;
  };

  out.push(4, 6, 0); // MainStreamsInfo, PackInfo, payload offset from signature.
  number(members.length);
  byte(9);
  for (const { bytes } of members) number(bytes.length);
  digests(members.map(({ packedCrc }) => packedCrc));
  out.push(0, 7, 11);
  number(members.length);
  byte(0); // Inline folders.
  for (const { coder } of members) {
    byte(1); // One coder.
    byte(coder.method.length / 2 | (coder.properties.length ? 32 : 0));
    hex(coder.method);
    if (coder.properties.length) {
      number(coder.properties.length / 2);
      hex(coder.properties);
    }
  }
  byte(12);
  for (const { decoded } of members) number(decoded);
  digests(members.map(({ folderCrc }) => folderCrc));
  byte(0);
  const substreams = members.filter(({ folderCrc }) => folderCrc === undefined).map(({ substreamCrc }) => substreamCrc);
  if (substreams.some((value) => value !== undefined)) {
    byte(8);
    digests(substreams);
    byte(0);
  }
  byte(0);
  return Uint8Array.from(out);
}
