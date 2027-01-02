/** Replace a stored member while retaining inline archive and file metadata. @module */
import { FormatError, unsupported } from "../../format/error.ts";
import { createByteSource } from "../../source.ts";
import { Admission, checksum, Cursor } from "./cursor.ts";
import { streams } from "./header.ts";
import { openSeven } from "./mod.ts";
import { mask, writeNumber } from "./field.ts";
import { type PackedMemberType, writeStreams } from "./streams.ts";

/** Find the raw metadata around MainStreamsInfo after the archive reader has validated it. */
function metadata(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const start = 32 + Number(view.getBigUint64(12, true));
  const header = bytes.subarray(start);
  const cursor = new Cursor(header);
  cursor.expect(1);
  let left = header.length - cursor.remaining;
  let tag = cursor.number();
  if (tag === 2) {
    while (cursor.number() !== 0) cursor.take(cursor.number());
    left = header.length - cursor.remaining;
    tag = cursor.number();
  }
  let filesAt = left;
  if (tag === 4) {
    streams(cursor, new Admission({}));
    filesAt = header.length - cursor.remaining;
    tag = cursor.number();
  }
  if (tag !== 5) throw unsupported("7z replacement needs inline file properties.");
  return {
    start,
    prefix: header.subarray(0, left),
    files: header.subarray(filesAt),
  };
}

/** Retain property records byte for byte, separating only the bitmaps tied to stream presence. */
function fileProperties(bytes: Uint8Array) {
  const cursor = new Cursor(bytes);
  cursor.expect(5);
  cursor.number(); // This replacement keeps the original file count and order.
  const head = bytes.subarray(0, bytes.length - cursor.remaining);
  const properties: Uint8Array[] = [];
  let at = head.length;
  while (true) {
    const tag = cursor.number();
    if (tag === 0) return { head, properties, tail: bytes.subarray(at) };
    cursor.take(cursor.number());
    const end = bytes.length - cursor.remaining;
    // Anti entries are already refused by preflight. Any legacy all-zero Anti bitmap
    // can be omitted when the empty-stream ordinal mapping changes.
    if (tag !== 14 && tag !== 15 && tag !== 16) properties.push(bytes.subarray(at, end));
    at = end;
  }
}

/** Emit an optional FilesInfo bitmap in front of the preserved inline properties. */
function presence(tag: number, flags: readonly boolean[]): Uint8Array {
  if (!flags.some(Boolean)) return new Uint8Array();
  const body = mask(flags);
  const prefix = [tag];
  writeNumber(body.length, (byte) => prefix.push(byte));
  const field = new Uint8Array(prefix.length + body.length);
  field.set(prefix);
  field.set(body, prefix.length);
  return field;
}

/** Preflight independent streams, names, and extents before a mounted writer accepts input. */
export async function openSevenReplacement(bytes: Uint8Array, name: string, maximum: number, signal?: AbortSignal) {
  const archive = await openSeven(createByteSource(bytes), {
    maxSourceBytes: maximum * 2,
    maxDecodedBytes: maximum * 2,
    maxOutputBytes: maximum,
    ...(signal ? { signal } : {}),
  });
  const matches = archive.entries.filter((entry) => entry.name === name && entry.kind === "file");
  const target = matches[0];
  if (
    matches.length !== 1 || !target || archive.headers.decoded ||
    archive.entries.some((entry) => entry.kind !== "file" && entry.kind !== "directory") ||
    archive.folders.some((folder) => !folder.readable || folder.coders.length !== 1 || folder.size === 0)
  ) {
    throw unsupported(
      "7z replacement requires one uniquely named file in a plain-header archive with independent supported streams.",
    );
  }
  const before = metadata(bytes);
  let end = 32;
  for (const pack of archive.packs) {
    if (pack.offset !== end) {
      throw unsupported("7z replacement cannot preserve bytes outside contiguous independent streams.");
    }
    end += pack.size;
  }
  if (end !== before.start) throw unsupported("7z replacement cannot preserve trailing packed bytes.");

  return {
    size: target.size,
    read: async () => (await archive.read(target.id)).bytes,
    async replace(replacement: Uint8Array, active?: AbortSignal) {
      const oldPacked = target.folderId === undefined ? 0 : archive.packs[target.folderId]!.size;
      const packedLength = before.start - 32 - oldPacked + replacement.length;
      if (packedLength > maximum - 32) {
        throw new FormatError("budget-exceeded", "7z replacement exceeds the archive byte budget.");
      }
      const members: PackedMemberType[] = [];
      for (const entry of archive.entries) {
        active?.throwIfAborted();
        if (entry.id === target.id) {
          if (replacement.length) {
            members.push({
              bytes: replacement,
              decoded: replacement.length,
              coder: { method: "00", properties: "" },
              folderCrc: checksum(replacement),
            });
          }
          continue;
        }
        if (entry.folderId === undefined) continue;
        // Verify the untouched member before borrowing its original packed bytes.
        // A supported LZMA stream remains compressed instead of being rewritten as COPY.
        await archive.read(entry.id, active ? { signal: active } : {});
        const pack = archive.packs[entry.folderId]!;
        const folder = archive.folders[entry.folderId]!;
        members.push({
          bytes: bytes.subarray(pack.offset, pack.offset + pack.size),
          decoded: folder.size,
          coder: folder.coders[0]!,
          ...(pack.crc === undefined ? {} : { packedCrc: pack.crc }),
          ...(folder.crc === undefined ? {} : { folderCrc: folder.crc }),
          ...(entry.crcSource === "substream" && entry.crc !== undefined ? { substreamCrc: entry.crc } : {}),
        });
      }
      let files = [before.files];
      if ((target.size === 0) !== (replacement.length === 0)) {
        // A stream appears or disappears. Keep file ordinals and rewrite only the presence bitmaps.
        const empty = archive.entries.map((entry) =>
          entry.id === target.id ? replacement.length === 0 : entry.size === 0
        );
        const emptyFiles = archive.entries.filter((entry) => empty[entry.id]).map((entry) => entry.kind === "file");
        const original = fileProperties(before.files);
        files = [original.head, presence(14, empty), presence(15, emptyFiles), ...original.properties, original.tail];
      }
      const parts = [
        bytes.subarray(0, 32),
        ...members.map(({ bytes }) => bytes),
        before.prefix,
        writeStreams(members),
        ...files,
      ];
      const size = parts.reduce((total, part) => total + part.length, 0);
      if (size > maximum) throw new FormatError("budget-exceeded", "Preserved 7z metadata exceeds the archive limit.");
      const result = new Uint8Array(size);
      let at = 0;
      for (const part of parts) {
        result.set(part, at);
        at += part.length;
      }
      const signature = new DataView(result.buffer);
      signature.setBigUint64(12, BigInt(packedLength), true);
      signature.setBigUint64(20, BigInt(size - 32 - packedLength), true);
      signature.setUint32(28, checksum(result.subarray(32 + packedLength)), true);
      signature.setUint32(8, checksum(result.subarray(12, 32)), true);
      return result;
    },
  };
}
