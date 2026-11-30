/** UDF volume recognition, descriptor sequences, integrity and the file-set descriptor. @module */
import { toSafeInteger } from "../../format/budget.ts";
import type { FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import { addressOf, bytesOf, charspec, decodeLatin1, domain, rangeOf, tag, zeros } from "./parse.ts";
import type { AreaType } from "./parse.ts";

/** Resolved open limits; see the `max*` fields of `UdfOpenOptionsType` for each default. */
export interface MaximumType {
  readonly descriptors: number;
  readonly entries: number;
  readonly depth: number;
  readonly directories: number;
  readonly names: number;
  readonly extents: number;
}

/** The one physical partition and the root directory ICB address found by {@link readVolume}. */
export interface VolumeType extends AreaType {
  readonly number: number;
  readonly root: { readonly block: number; readonly length: number };
}

/**
 * Reads the volume structures that lead to the root directory.
 *
 * The order is fixed by UDF 1.02: the recognition sequence (BEA01, NSR02, TEA01) in sectors 16 to 255, the anchor at
 * sector 256, the main volume descriptor sequence, the logical volume integrity sequence, and the file-set
 * descriptor. All descriptors together count against `maximum.descriptors`.
 */
export async function readVolume(work: FormatBudget, size: number, maximum: MaximumType): Promise<VolumeType> {
  let descriptors = 0;
  const system = async (block: number): Promise<Uint8Array> => {
    if (++descriptors > maximum.descriptors) {
      throw new FormatError("budget-exceeded", "UDF system descriptors exceed policy.");
    }
    const bytes = await work.read(bytesOf(block, 2048, size), 2048);
    work.decoded(bytes.length);
    return bytes;
  };
  let beginning = false;
  let recognized = false;
  let terminated = false;
  for (let block = 16; block < 256; block++) {
    const bytes = await system(block);
    const id = decodeLatin1(bytes.subarray(1, 6));
    // ISO bridge descriptors can precede the extended recognition area.
    if (!beginning && id === "CD001") continue;
    if (bytes[0] !== 0 || bytes[6] !== 1) throw invalid("UDF recognition descriptor framing differs.");
    if (!beginning && id === "BEA01") {
      beginning = true;
      continue;
    }
    if (beginning && !recognized && id === "NSR02") {
      recognized = true;
      continue;
    }
    if (beginning && recognized && id === "TEA01") {
      terminated = true;
      break;
    }
    throw unsupported("UDF recognition sequence must contain BEA01, NSR02 and TEA01.");
  }
  if (!terminated) throw invalid("UDF recognition terminator is missing.");
  const anchor = await system(256);
  tag(anchor, 256, 512, 2);
  const anchorData = createView(anchor);
  const sequenceLength = anchorData.getUint32(16, true);
  const sequenceBlock = anchorData.getUint32(20, true);
  if (sequenceLength < 16 * 2048 || sequenceLength % 2048) {
    throw invalid("UDF main descriptor extent must contain complete sectors.");
  }
  bytesOf(sequenceBlock, sequenceLength, size);
  let partition: Uint8Array | undefined;
  let logical: Uint8Array | undefined;
  let primary = false;
  terminated = false;
  for (let at = 0; at < sequenceLength / 2048; at++) {
    const block = sequenceBlock + at;
    const bytes = await system(block);
    const id = tag(bytes, block, 16);
    if (id === 8) {
      tag(bytes, block, 512, 8);
      terminated = true;
      break;
    }
    if (id === 1) {
      tag(bytes, block, 512, 1);
      if (primary) throw unsupported("UDF duplicate prevailing primary descriptors are unsupported.");
      if (createView(bytes).getUint16(56, true) !== 1 || createView(bytes).getUint16(58, true) !== 1) {
        throw unsupported("UDF multi-volume sets are unsupported.");
      }
      primary = true;
    } else if (id === 5) {
      tag(bytes, block, 512, 5);
      if (partition) throw unsupported("UDF requires exactly one physical partition descriptor.");
      partition = bytes;
    } else if (id === 6) {
      tag(bytes, block, 440);
      if (logical) throw unsupported("UDF duplicate prevailing logical descriptors are unsupported.");
      logical = bytes;
    } else if (id !== 4 && id !== 7) throw unsupported("UDF continuation or unknown volume descriptor is unsupported.");
  }
  if (!terminated || !primary || !partition || !logical) throw invalid("UDF main descriptor sequence is incomplete.");
  const pd = createView(partition);
  if (
    pd.getUint16(20, true) !== 1 || pd.getUint32(184, true) !== 1 ||
    decodeLatin1(partition.subarray(25, 31)) !== "+NSR02"
  ) {
    throw unsupported("UDF requires an allocated read-only NSR02 partition.");
  }
  zeros(partition.subarray(31, 48), "partition contents identifier padding");
  const partitionNumber = pd.getUint16(22, true);
  const partitionLength = toSafeInteger(BigInt(pd.getUint32(192, true)) * 2048n, "UDF integer");
  const partitionOffset = bytesOf(pd.getUint32(188, true), partitionLength, size);
  const ld = createView(logical);
  if (ld.getUint32(212, true) !== 2048 || ld.getUint32(264, true) !== 6 || ld.getUint32(268, true) !== 1) {
    throw unsupported("UDF needs one type-1 partition map and 2048-byte logical blocks.");
  }
  tag(logical, ld.getUint32(12, true), 446);
  if (
    logical[440] !== 1 || logical[441] !== 6 || ld.getUint16(442, true) !== 1 ||
    ld.getUint16(444, true) !== partitionNumber
  ) throw unsupported("UDF physical partition map differs from its descriptor.");
  charspec(logical.subarray(20, 84));
  domain(logical.subarray(216, 248));
  const area: AreaType = { offset: partitionOffset, length: partitionLength };
  const integrityLength = ld.getUint32(432, true);
  const integrityBlock = ld.getUint32(436, true);
  if (!integrityLength || integrityLength % 2048) throw invalid("UDF integrity sequence is missing or unaligned.");
  bytesOf(integrityBlock, integrityLength, size);
  let closed = false;
  terminated = false;
  for (let at = 0; at < integrityLength / 2048; at++) {
    const block = integrityBlock + at;
    const bytes = await system(block);
    const id = tag(bytes, block, 16);
    if (id === 8) {
      tag(bytes, block, 512, 8);
      terminated = true;
      break;
    }
    if (id !== 9 || closed) throw unsupported("UDF requires one closed integrity descriptor.");
    const data = createView(bytes);
    tag(bytes, block, 80, 9);
    const count = data.getUint32(72, true);
    const implementation = data.getUint32(76, true);
    if (count !== 1 || implementation < 46 || implementation > 2048 - 88) {
      throw unsupported("UDF integrity tables exceed the single partition profile.");
    }
    tag(bytes, block, 88 + implementation, 9);
    if (data.getUint32(28, true) !== 1 || data.getUint32(32, true) !== 0) {
      throw unsupported("UDF open or chained integrity state is unsupported.");
    }
    if (data.getUint16(128, true) > 0x0102) throw unsupported("UDF minimum reader revision exceeds 1.02.");
    closed = true;
  }
  if (!closed || !terminated) throw invalid("UDF closed integrity sequence terminator is missing.");
  const fileSet = addressOf(area, logical, 248);
  if (fileSet.length < 512 || fileSet.length % 2048 && fileSet.length !== 512) {
    throw unsupported("UDF file-set sequence requires a complete descriptor or sectors.");
  }
  let fsd: Uint8Array | undefined;
  for (let at = 0; at < Math.ceil(fileSet.length / 2048); at++) {
    if (++descriptors > maximum.descriptors) {
      throw new FormatError("budget-exceeded", "UDF system descriptors exceed policy.");
    }
    const length = Math.min(2048, fileSet.length - at * 2048);
    const bytes = await work.read(rangeOf(area, fileSet.block + at, length), length);
    work.decoded(length);
    const id = tag(bytes, fileSet.block + at, 512);
    if (id === 8) break;
    if (id !== 256 || fsd) throw unsupported("UDF requires exactly one file-set descriptor.");
    fsd = bytes;
  }
  if (!fsd) throw invalid("UDF file-set descriptor is missing.");
  charspec(fsd.subarray(48, 112));
  charspec(fsd.subarray(240, 304));
  domain(fsd.subarray(416, 448));
  if (
    createView(fsd).getUint32(40, true) !== 0 || createView(fsd).getUint32(44, true) !== 0 ||
    createView(fsd).getUint32(448, true) !== 0
  ) throw unsupported("UDF multiple file sets or file-set continuation is unsupported.");
  const rootAddress = addressOf(area, fsd, 400);
  return { number: partitionNumber, offset: partitionOffset, length: partitionLength, root: rootAddress };
}
