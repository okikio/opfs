/** Replace a stored member while retaining inline archive and file metadata. @module */
import { FormatError, unsupported } from "../../format/error.ts";
import { createByteSource } from "../../source.ts";
import { Admission, checksum, Cursor } from "./cursor.ts";
import { streams } from "./header.ts";
import { openSeven } from "./mod.ts";
import { type SevenWriteEntryType, writeSeven } from "./write.ts";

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
    streams: header.subarray(left, filesAt),
    files: header.subarray(filesAt),
  };
}

/** Retain property records byte for byte, separating only the bitmaps tied to stream presence. */
function fileProperties(bytes: Uint8Array) {
  const cursor = new Cursor(bytes);
  cursor.expect(5);
  cursor.number(); // This replacement keeps the original file count and order.
  const head = bytes.subarray(0, bytes.length - cursor.remaining);
  const flags: Uint8Array[] = [];
  const properties: Uint8Array[] = [];
  let at = head.length;
  while (true) {
    const tag = cursor.number();
    if (tag === 0) return { head, flags, properties, tail: bytes.subarray(at) };
    cursor.take(cursor.number());
    const end = bytes.length - cursor.remaining;
    // Anti entries are already refused by preflight. Any legacy all-zero Anti bitmap
    // can be omitted when the empty-stream ordinal mapping changes.
    if (tag === 14 || tag === 15) flags.push(bytes.subarray(at, end));
    else if (tag !== 16) properties.push(bytes.subarray(at, end));
    at = end;
  }
}

/** Preflight COPY, name, and extent assumptions before a mounted writer accepts input. */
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
    archive.folders.some((folder) => !folder.readable || folder.coders[0]?.method !== "00" || folder.size === 0)
  ) throw unsupported("7z replacement requires one uniquely named file in a plain-header COPY archive.");
  const before = metadata(bytes);
  let end = 32;
  for (const pack of archive.packs) {
    if (pack.offset !== end) throw unsupported("7z replacement cannot preserve bytes outside contiguous COPY streams.");
    end += pack.size;
  }
  if (end !== before.start) throw unsupported("7z replacement cannot preserve trailing packed bytes.");

  return {
    size: target.size,
    read: async () => (await archive.read(target.id)).bytes,
    async replace(replacement: Uint8Array, active?: AbortSignal) {
      if (replacement.length > maximum - (before.start - 32 - target.size)) {
        throw new FormatError("budget-exceeded", "7z replacement exceeds the archive byte budget.");
      }
      const entries: SevenWriteEntryType[] = [];
      for (const entry of archive.entries) {
        active?.throwIfAborted();
        entries.push(
          entry.kind === "directory" ? { kind: "directory", name: entry.name } : {
            name: entry.name,
            bytes: entry.id === target.id
              ? replacement
              : (await archive.read(entry.id, active ? { signal: active } : {})).bytes,
          },
        );
      }
      const fresh = writeSeven(entries, { maxArchiveBytes: maximum });
      const layout = metadata(fresh);
      let files = [before.files];
      if ((target.size === 0) !== (replacement.length === 0)) {
        // A stream appears or disappears. Use the new ordinal bitmaps while retaining
        // all other original properties, including fields the read API does not expose.
        const original = fileProperties(before.files);
        files = [original.head, ...fileProperties(layout.files).flags, ...original.properties, original.tail];
      }
      const parts = [fresh.subarray(0, layout.start), before.prefix, layout.streams, ...files];
      const size = parts.reduce((total, part) => total + part.length, 0);
      if (size > maximum) throw new FormatError("budget-exceeded", "Preserved 7z metadata exceeds the archive limit.");
      const result = new Uint8Array(size);
      let at = 0;
      for (const part of parts) {
        result.set(part, at);
        at += part.length;
      }
      const signature = new DataView(result.buffer);
      signature.setBigUint64(20, BigInt(size - layout.start), true);
      signature.setUint32(28, checksum(result.subarray(layout.start)), true);
      signature.setUint32(8, checksum(result.subarray(12, 32)), true);
      return result;
    },
  };
}
