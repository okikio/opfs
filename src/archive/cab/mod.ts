/** Bounded Microsoft Cabinet inspection and NONE/MSZIP folder previews. @module */
import type { ByteSource } from "../../source.ts";
import { Archive } from "./archive.ts";
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type { CabArchive, CabBlockType, CabEntryType, CabFolderType, CabOpenOptionsType } from "./types.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** A bounded standalone v1.3 cabinet: listing accepts known codecs; NONE and MSZIP folders are readable. */
export async function openCab(source: ByteSource, options: CabOpenOptionsType = {}): Promise<CabArchive> {
  options = { ...options };
  const archiveSignal = options.signal;
  const { size, identity, stability } = source;
  assertInteger(size, "CAB source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown CAB source stability evidence.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("CAB source identity must be a string of at most 8192 UTF16 code units.");
  }
  if (!stability && !options.allowUnverifiedSource) {
    throw unsupported("CAB index reads require declared source stability or explicit unverified-source acceptance.");
  }
  const maxFolders = options.maxFolders ?? 256;
  const maxEntries = options.maxEntries ?? 100000;
  const maxBlocks = options.maxBlocks ?? 100000;
  const maxNameBytes = options.maxNameBytes ?? 256;
  const maxMetadataBytes = options.maxMetadataBytes ?? 1024 * 1024;
  for (const [name, value] of Object.entries({ maxFolders, maxEntries, maxBlocks, maxNameBytes, maxMetadataBytes })) {
    assertInteger(value, name);
  }
  if (maxNameBytes > 256) throw new RangeError("CAB profile filename limit is 256 encoded bytes including NUL.");
  const snapshot: ByteSource = {
    size,
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
    read: source.read.bind(source),
  };
  const localLedger = createFormatLedger(options);
  const openingLedger = options.ledger;
  const lifetime: FormatLedger = {
    reserve(kind, count) {
      localLedger.reserve(kind, count);
      openingLedger?.reserve(kind, count);
    },
    inspect: () => localLedger.inspect(),
  };
  const budget = new FormatBudget(snapshot, { ...options, ledger: lifetime }, archiveSignal);
  let metadata = 0;
  // Reserve metadata before source allocation; bytes read ahead within the file table count too.
  const readMetadata = async (offset: number, length: number): Promise<Uint8Array> => {
    if (length > maxMetadataBytes - metadata) throw new FormatError("budget-exceeded", "CAB metadata limit exceeded.");
    metadata += length;
    budget.decoded(length);
    return await budget.read(offset, length);
  };
  const header = await readMetadata(0, 36);
  const h = createView(header);
  if (h.getUint32(0, true) !== 0x4643534d) throw invalid("CAB signature must be MSCF at source offset zero.");
  if (h.getUint32(4, true) || h.getUint32(12, true) || h.getUint32(20, true)) {
    throw invalid("CAB reserved header words must be zero.");
  }
  if (header[24] !== 3 || header[25] !== 1) throw unsupported("Only CAB format version 1.3 is supported.");
  if (h.getUint32(8, true) !== snapshot.size) throw invalid("CAB declared size must equal the complete source extent.");
  const filesAt = h.getUint32(16, true);
  const folderCount = h.getUint16(26, true);
  const fileCount = h.getUint16(28, true);
  const flags = h.getUint16(30, true);
  if ((flags & ~7) !== 0) throw unsupported("CAB header has unsupported flags.");
  if ((flags & 3) !== 0 || h.getUint16(34, true) !== 0) throw unsupported("Multi-cabinet CAB sets are not supported.");
  if (folderCount > maxFolders || fileCount > maxEntries) {
    throw new FormatError("budget-exceeded", "CAB directory count limit exceeded.");
  }
  if (folderCount === 0) throw unsupported("This CAB profile requires at least one folder.");
  let at = 36;
  let folderReserve = 0;
  let blockReserve = 0;
  if (flags & 4) {
    const reserved = createView(await readMetadata(at, 4));
    const headerReserve = reserved.getUint16(0, true);
    folderReserve = reserved.getUint8(2);
    blockReserve = reserved.getUint8(3);
    at += 4;
    await readMetadata(at, headerReserve);
    at += headerReserve;
  }
  const descriptors: { offset: number; count: number; code: number }[] = [];
  for (let id = 0; id < folderCount; id++) {
    const folder = createView(await readMetadata(at, 8 + folderReserve));
    const offset = folder.getUint32(0, true);
    const count = folder.getUint16(4, true);
    const code = folder.getUint16(6, true);
    if ((code & 15) > 3 || ((code & 15) === 0 && code !== 0)) {
      throw unsupported("CAB folder compression profile is not supported.");
    }
    descriptors.push({ offset, count, code });
    at += 8 + folderReserve;
  }
  if (filesAt < at) throw invalid("CAB file table overlaps the header or folder table.");
  const dataStart = descriptors.reduce((minimum, folder) => Math.min(minimum, folder.offset), snapshot.size);
  if (dataStart < filesAt || dataStart > snapshot.size) {
    throw invalid("CAB folder data starts outside the admitted data region.");
  }
  const entries: CabEntryType[] = [];
  at = filesAt;
  for (let id = 0; id < fileCount; id++) {
    if (16 > dataStart - at) throw invalid("CAB file header overlaps folder data.");
    const file = createView(await readMetadata(at, 16));
    const size = file.getUint32(0, true);
    const folderOffset = file.getUint32(4, true);
    const folderId = file.getUint16(8, true);
    const attributes = file.getUint16(14, true);
    if (folderId >= 0xfffd) throw unsupported("CAB file continuation markers require an unsupported cabinet set.");
    if (folderId >= folderCount) throw invalid("CAB file refers to a missing folder.");
    at += 16;
    const encoded = await readMetadata(at, Math.min(maxNameBytes, dataStart - at));
    const end = encoded.indexOf(0);
    if (end < 0) throw invalid("CAB filename terminator is missing or exceeds the admitted name limit.");
    if (end === 0) throw invalid("CAB filenames cannot be empty.");
    const nameBytes = encoded.subarray(0, end);
    if (!(attributes & 0x80) && nameBytes.some((byte) => byte > 127)) {
      throw unsupported("CAB non-ASCII names require the UTF-8 attribute; locale decoding is not implicit.");
    }
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(nameBytes);
    } catch {
      throw unsupported("CAB filename UTF-8 is invalid.");
    }
    entries.push(
      Object.freeze({
        id,
        name,
        size,
        folderId,
        folderOffset,
        date: file.getUint16(10, true),
        time: file.getUint16(12, true),
        attributes,
      }),
    );
    at += end + 1;
  }
  const directoryEnd = at;
  const folders: CabFolderType[] = [];
  const suffixes: Uint8Array[] = [];
  const spans: { start: number; end: number }[] = [];
  let blockCount = 0;
  for (let id = 0; id < descriptors.length; id++) {
    const descriptor = descriptors[id]!;
    if (descriptor.count > maxBlocks - blockCount) {
      throw new FormatError("budget-exceeded", "CAB block count limit exceeded.");
    }
    let position = descriptor.offset;
    if (position < directoryEnd || position > snapshot.size) {
      throw invalid("CAB folder data overlaps the directory or exceeds source.");
    }
    let size = 0;
    const blocks: CabBlockType[] = [];
    for (let index = 0; index < descriptor.count; index++) {
      const raw = await readMetadata(position, 8 + blockReserve);
      const block = createView(raw);
      const storedSize = block.getUint16(4, true);
      const plainSize = block.getUint16(6, true);
      if (plainSize === 0) throw unsupported("Split/zero-output CAB blocks are not supported.");
      if (plainSize > 32768) throw invalid("CAB uncompressed block exceeds 32 KiB.");
      if (
        storedSize === 0 || (descriptor.code === 0 && storedSize !== plainSize) ||
        (descriptor.code === 1 && (storedSize < 3 || storedSize > 32780))
      ) {
        throw invalid("CAB block sizes do not match the folder profile.");
      }
      position += 8 + blockReserve;
      if (storedSize > snapshot.size - position) throw invalid("CAB block payload exceeds source.");
      blocks.push(
        Object.freeze({
          id: blockCount++,
          folderId: id,
          folderOffset: size,
          offset: position,
          storedSize,
          size: plainSize,
          checksum: block.getUint32(0, true),
        }),
      );
      // Read support excludes nonzero block reserves; do not assume their ambiguous checksum scope.
      suffixes.push(raw.slice(4, 8));
      position += storedSize;
      size += plainSize;
    }
    spans.push({ start: descriptor.offset, end: position });
    const compression = (["none", "mszip", "quantum", "lzx"] as const)[descriptor.code & 15]!;
    folders.push(
      Object.freeze({
        id,
        compression,
        compressionCode: descriptor.code,
        size,
        readable: (descriptor.code === 0 || descriptor.code === 1) && blockReserve === 0,
        blockReserveBytes: blockReserve,
        blocks: Object.freeze(blocks),
      }),
    );
  }
  spans.sort((left, right) => left.start - right.start);
  let previousEnd = directoryEnd;
  for (const span of spans) {
    if (span.start < previousEnd) throw invalid("CAB physical folder extents overlap.");
    previousEnd = span.end;
  }
  if (previousEnd !== snapshot.size) throw unsupported("CAB trailing data outside the last folder is not supported.");
  for (const entry of entries) {
    const folder = folders[entry.folderId]!;
    if (entry.folderOffset > folder.size || entry.size > folder.size - entry.folderOffset) {
      throw invalid("CAB file range exceeds its logical folder.");
    }
  }
  return Object.freeze(
    new Archive({
      snapshot,
      signal: archiveSignal,
      lifetime,
      opening: openingLedger,
      entries,
      folders,
      suffixes,
      work: budget.inspect(),
    }),
  );
}

export type {
  CabArchive,
  CabBlockReadType,
  CabBlockType,
  CabEntryType,
  CabFolderType,
  CabOpenOptionsType,
  CabReadOptionsType,
  CabReadType,
} from "./types.ts";
