/** Builds small classic ZIP reader fixtures with independent Node zlib payloads and CRCs. @module */
import { crc32, deflateRawSync } from "node:zlib";

interface EntryType {
  readonly name: string;
  readonly bytes: Uint8Array;
  /** Raw DEFLATE bytes, including any intentionally malformed test suffix. */
  readonly packed?: Uint8Array;
}

/** Store entries with no packed override. Write matching local and central authority without a data descriptor. */
export function zipFixture(entries: readonly EntryType[]): Uint8Array {
  const members = entries.map((entry) => ({
    ...entry,
    filename: new TextEncoder().encode(entry.name),
    payload: entry.packed ?? entry.bytes,
    method: entry.packed ? 8 : 0,
    checksum: crc32(entry.bytes),
  }));
  const endOfMembers = members.reduce((sum, entry) => sum + 30 + entry.filename.length + entry.payload.length, 0);
  const endOfDirectory = endOfMembers + members.reduce((sum, entry) => sum + 46 + entry.filename.length, 0);
  const output = new Uint8Array(endOfDirectory + 22);
  const view = new DataView(output.buffer);
  let local = 0;
  let directory = endOfMembers;
  for (const { bytes, payload, filename, method, checksum } of members) {
    view.setUint32(local, 0x04034b50, true);
    view.setUint16(local + 4, 20, true);
    view.setUint16(local + 8, method, true);
    view.setUint32(local + 14, checksum, true);
    view.setUint32(local + 18, payload.length, true);
    view.setUint32(local + 22, bytes.length, true);
    view.setUint16(local + 26, filename.length, true);
    output.set(filename, local + 30);
    output.set(payload, local + 30 + filename.length);

    view.setUint32(directory, 0x02014b50, true);
    view.setUint16(directory + 4, 20, true);
    output.set(output.subarray(local + 4, local + 28), directory + 6);
    view.setUint32(directory + 42, local, true);
    output.set(filename, directory + 46);
    local += 30 + filename.length + payload.length;
    directory += 46 + filename.length;
  }
  view.setUint32(directory, 0x06054b50, true);
  view.setUint16(directory + 8, members.length, true);
  view.setUint16(directory + 10, members.length, true);
  view.setUint32(directory + 12, directory - endOfMembers, true);
  view.setUint32(directory + 16, endOfMembers, true);
  return output;
}

/** Independently encode a method-8 member while keeping its uncompressed authority visible. */
export function zipDeflated(name: string, bytes: Uint8Array): EntryType {
  return { name, bytes, packed: deflateRawSync(bytes) };
}
