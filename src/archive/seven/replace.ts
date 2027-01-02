/** Replace a stored member while retaining inline archive and file metadata. @module */
import { invalid, unsupported } from "../../format/error.ts";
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
  if (tag !== 4) throw unsupported("7z replacement needs a plain header with packed streams.");
  streams(cursor, new Admission({}));
  return {
    start,
    prefix: header.subarray(0, left),
    streams: header.subarray(left, header.length - cursor.remaining),
    files: header.subarray(header.length - cursor.remaining),
  };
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
    matches.length !== 1 || !target?.size || archive.headers.decoded ||
    archive.entries.some((entry) => entry.kind !== "file" && entry.kind !== "directory") ||
    archive.folders.some((folder) => !folder.readable || folder.coders[0]?.method !== "00" || folder.size === 0)
  ) throw unsupported("7z replacement requires one named nonempty file in a plain-header COPY archive.");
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
      // FilesInfo binds streams by ordinal. Keeping the nonempty bitmap unchanged lets us carry
      // every original property verbatim, including fields the read API does not expose.
      if (replacement.length === 0) throw unsupported("7z COPY replacement needs a nonempty stored payload.");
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
      const size = layout.start + before.prefix.length + layout.streams.length + before.files.length;
      if (size > maximum) throw invalid("Rebuilt 7z metadata exceeds the admitted archive size.");
      const result = new Uint8Array(size);
      result.set(fresh.subarray(0, layout.start));
      result.set(before.prefix, layout.start);
      const at = layout.start + before.prefix.length;
      result.set(layout.streams, at);
      result.set(before.files, at + layout.streams.length);
      const signature = new DataView(result.buffer);
      signature.setBigUint64(20, BigInt(size - layout.start), true);
      signature.setUint32(28, checksum(result.subarray(layout.start)), true);
      signature.setUint32(8, checksum(result.subarray(12, 32)), true);
      return result;
    },
  };
}
