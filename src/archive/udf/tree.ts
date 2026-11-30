/** UDF directory tree walk from the root ICB. @module */
import { toSafeInteger } from "../../format/budget.ts";
import type { FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { UdfEntryType, UdfExtentType } from "./types.ts";
import { addressOf, copy, nameOf, rangeOf, tag, zeros } from "./parse.ts";
import type { admission, FileType } from "./parse.ts";
import type { MaximumType, VolumeType } from "./volume.ts";

/**
 * Walks the directory tree breadth first and returns its entries.
 *
 * Each ICB is read once and cached by block, so two names for one file share one checked descriptor. A directory
 * that is reached twice is a cycle or a second parent, and the walk fails. Directory bytes, depth, entries, names and
 * extents each count against their own `maximum`.
 */
export async function readTree(
  work: FormatBudget,
  admitted: ReturnType<typeof admission>,
  signal: AbortSignal | undefined,
  maximum: MaximumType,
  volume: VolumeType,
): Promise<UdfEntryType[]> {
  const files = new Map<number, FileType>();
  let extentCount = 0;
  const getFile = async (address: { block: number; length: number }): Promise<FileType> => {
    if (address.length < 176 || address.length > 2048) throw unsupported("UDF requires one direct-entry ICB sector.");
    const cached = files.get(address.block);
    if (cached) {
      if (cached.descriptorBytes > address.length) {
        throw invalid("UDF alias ICB extent truncates its cached descriptor.");
      }
      return cached;
    }
    const bytes = await work.read(rangeOf(volume, address.block, 2048), 2048);
    work.decoded(2048);
    tag(bytes, address.block, 176, 261);
    const data = createView(bytes);
    if (
      data.getUint16(20, true) !== 4 || data.getUint16(24, true) !== 1 || bytes[26] !== 0 ||
      data.getUint32(16, true) !== 0
    ) throw unsupported("UDF requires ICB strategy4 with one direct entry.");
    const kind = bytes[27] === 4 ? "directory" : bytes[27] === 5 ? "file" : undefined;
    if (kind === undefined) throw unsupported("UDF non-regular files and symbolic links are unsupported.");
    const flags = data.getUint16(34, true);
    if (flags & 0xf808 || (flags & 7) > 1) {
      throw unsupported("UDF transformed, multiversion, embedded or unsupported allocation profile.");
    }
    if (bytes[50] || bytes[51] || data.getUint32(52, true) || data.getUint32(112, true)) {
      throw unsupported("UDF record formats or external extended-attribute ICBs are unsupported.");
    }
    const size = toSafeInteger(data.getBigUint64(56, true), "UDF integer");
    const ea = data.getUint32(168, true);
    const ads = data.getUint32(172, true);
    if (ea > 2048 - 176 || ads > 2048 - 176 - ea) throw invalid("UDF FE variable fields exceed its sector.");
    if (176 + ea + ads > address.length || data.getUint16(10, true) + 16 > address.length) {
      throw invalid("UDF FE exceeds its declared ICB extent.");
    }
    tag(bytes, address.block, 176 + ea + ads, 261);
    const allocation = (flags & 7) === 0 ? "short" : "long";
    const width = allocation === "short" ? 8 : 16;
    if (ads % width) throw invalid("UDF allocation array has a partial descriptor.");
    if (ads / width > maximum.extents - extentCount) {
      throw new FormatError("budget-exceeded", "UDF extents exceed policy.");
    }
    extentCount += ads / width;
    work.output(ads / width * 24);
    const extents: UdfExtentType[] = [];
    let recorded = 0;
    for (let at = 176 + ea; at < 176 + ea + ads; at += width) {
      const length = data.getUint32(at, true);
      if (length >>> 30) throw unsupported("UDF sparse, unrecorded and continuation extents are unsupported.");
      const block = data.getUint32(at + 4, true);
      if (allocation === "long") addressOf(volume, bytes, at);
      if (!length) continue;
      const offset = rangeOf(volume, block, length);
      if (recorded >= size || length > size - recorded) {
        throw invalid("UDF recorded extents exceed information length.");
      }
      extents.push(Object.freeze({ offset, length }));
      recorded += length;
    }
    if (recorded !== size) throw invalid("UDF recorded extents differ from information length.");
    const file: FileType = {
      size,
      kind,
      allocation,
      extents: Object.freeze(extents),
      descriptorBytes: Math.max(176 + ea + ads, data.getUint16(10, true) + 16),
    };
    files.set(address.block, file);
    return file;
  };
  const entries: UdfEntryType[] = [];
  const root = await getFile(volume.root);
  if (root.kind !== "directory") throw invalid("UDF root ICB is not a directory.");
  let directoryBytes = 0;
  const queue: { id: number; parentBlock: number; block: number; depth: number; file: typeof root }[] = [];
  const visited = new Set<number>();
  const enqueue = (id: number, parentBlock: number, block: number, depth: number, file: typeof root): void => {
    if (depth > maximum.depth) throw new FormatError("budget-exceeded", "UDF directory depth exceeds policy.");
    if (visited.has(block)) throw unsupported("UDF directory cycles and multiple parents are unsupported.");
    if (file.size > maximum.directories - directoryBytes) {
      throw new FormatError("budget-exceeded", "UDF directory extents exceed policy.");
    }
    directoryBytes += file.size;
    visited.add(block);
    queue.push({ id, parentBlock, block, depth, file });
  };
  enqueue(-1, volume.root.block, volume.root.block, 0, root);
  let records = 0;
  let names = 0;
  const encoder = new TextEncoder();
  for (let index = 0; index < queue.length; index++) {
    const directory = queue[index]!;
    work.decoded(directory.file.size);
    const bytes = await copy(directory.file, 0, directory.file.size, work, admitted, signal);
    let at = 0;
    let parents = 0;
    for (; at < bytes.length;) {
      if (++records > maximum.entries) {
        throw new FormatError("budget-exceeded", "UDF directory identifiers exceed policy.");
      }
      if (bytes.length - at < 38) throw invalid("UDF directory identifier is truncated.");
      const data = createView(bytes.subarray(at));
      const nameBytes = bytes[at + 19]!;
      const implementation = data.getUint16(36, true);
      const unpadded = 38 + implementation + nameBytes;
      const length = Math.ceil(unpadded / 4) * 4;
      if (implementation % 4 || implementation !== 0 && implementation < 32 || length > bytes.length - at) {
        throw invalid("UDF directory identifier fields exceed its extent.");
      }
      let logical = 0;
      let physical = -1;
      for (const extent of directory.file.extents) {
        if (at < logical + extent.length) {
          physical = extent.offset + at - logical;
          break;
        }
        logical += extent.length;
      }
      const record = bytes.subarray(at, at + length);
      tag(record, Math.floor((physical - volume.offset) / 2048), length, 257);
      zeros(record.subarray(unpadded), "FID padding");
      if (data.getUint16(16, true) !== 1 || (record[18]! & 0xe0)) {
        throw unsupported("UDF file version or FID characteristics are unsupported.");
      }
      const flags = record[18]!;
      const address = addressOf(volume, record, 20);
      if (flags & 8) {
        if (nameBytes || !(flags & 2) || flags & 4 || address.block !== directory.parentBlock) {
          throw invalid("UDF parent FID differs from its known parent.");
        }
        parents++;
      } else if (!(flags & 4)) {
        const name = nameOf(record.subarray(38 + implementation, unpadded));
        const size = encoder.encode(name).length;
        if (size > maximum.names - names) {
          throw new FormatError("budget-exceeded", "UDF retained names exceed policy.");
        }
        names += size;
        work.output(size + 64);
        const file = await getFile(address);
        if ((file.kind === "directory") !== Boolean(flags & 2)) throw invalid("UDF FID kind differs from its ICB.");
        const id = entries.length;
        entries.push(
          Object.freeze({
            id,
            parentId: directory.id,
            name,
            kind: file.kind,
            recordOffset: physical,
            icb: address.block,
            size: file.size,
            hidden: Boolean(flags & 1),
            allocation: file.allocation,
            extents: file.extents,
          }),
        );
        if (file.kind === "directory") enqueue(id, directory.block, address.block, directory.depth + 1, file);
      }
      at += length;
    }
    if (parents !== 1) throw invalid("UDF directory must contain exactly one parent FID.");
  }
  return entries;
}
