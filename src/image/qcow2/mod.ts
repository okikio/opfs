/** Bounded standalone QCOW2 guest-byte views. No guest filesystem is mounted. @module */
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import { Ledgers } from "../../format/owners.ts";
import type { Qcow2Image, Qcow2OpenOptionsType } from "./types.ts";
import { copiedMask, Image, offsetMask } from "./image.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
export type {
  Qcow2Image,
  Qcow2OpenOptionsType,
  Qcow2ReadOptionsType,
  Qcow2ReadType,
  Qcow2SegmentType,
  Qcow2SourceOptionsType,
} from "./types.ts";

/** One mapped extent of the virtual disk. */
interface ExtentType {
  readonly start: number;
  readonly end: number;
  readonly role: string;
}

/**
 * Opens a QCOW2 virtual disk image (version 2 or 3) and reads guest bytes from it.
 *
 * Opening reads the header and the active L1 table and checks that the active mapping stays inside the file. A read
 * looks up only the clusters it needs; unallocated and zero clusters read as zeros without a source read. `source()` returns the guest disk as a
 * {@link ByteSource}, so you can open a filesystem image or archive inside the disk without copying it.
 *
 * An image with a backing file or with compressed clusters is refused with `FormatError` code `unsupported-profile`.
 * The reader does not repair the image, mount anything or close the source. Reference counts are not checked (`refcountValidation: "not-checked"`), and guest bytes have no checksum
 * (`integrity: "none"`). The source must declare its stability, or you must set `allowUnverifiedSource`.
 *
 * @example Read the first sector of the guest disk.
 * ```ts
 * import { openQcow2 } from "@okikio/opfs/image/qcow2";
 * import { createBlobSource } from "@okikio/opfs/source";
 *
 * const image = await openQcow2(createBlobSource(file));
 * console.log(image.size, image.clusterSize);
 * const { bytes } = await image.read({ offset: 0, length: 512 });
 * ```
 */
export async function openQcow2(input: ByteSource, supplied: Qcow2OpenOptionsType = {}): Promise<Qcow2Image> {
  const options = { ...supplied };
  const { size: physicalSize, stability, identity } = input;
  assertInteger(physicalSize, "QCOW2 physical size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown QCOW2 source stability.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("QCOW2 source identity must be a bounded string.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported("QCOW2 requires stable replay evidence.");
  }
  const sourceRead = input.read.bind(input);
  const source: ByteSource = Object.freeze({
    size: physicalSize,
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
    read(offset: number, length: number, opts: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
      opts.signal?.throwIfAborted();
      return sourceRead(offset, length, opts);
    },
  });
  const maximum = {
    guest: options.maxGuestBytes ?? 1024 ** 4,
    metadata: options.maxMetadataBytes ?? 8 * 1024 * 1024,
    entries: options.maxTableEntries ?? 1048576,
    l2: options.maxL2Tables ?? 1024,
    refcounts: options.maxRefcountBlocks ?? 65536,
    segments: options.maxSegments ?? 4096,
  };
  for (const [key, count] of Object.entries(maximum)) assertInteger(count, `QCOW2 maximum ${key}`);
  const local = createFormatLedger(options), ledgers = new Ledgers(local), opening = ledgers.capture(options.ledger);
  const budget = new FormatBudget(source, {
    ...options,
    ledger: ledgers.together([local, opening], options.signal),
  }, options.signal);
  let metadata = 0, tableEntries = 0;
  /** Metadata is copied before any following source read can reuse borrowed scratch. */
  const header = async (offset: number, length: number): Promise<Uint8Array> => {
    if (length > maximum.metadata - metadata) {
      throw new FormatError("budget-exceeded", "QCOW2 metadata limit exceeded.");
    }
    budget.decoded(length);
    const bytes = await budget.read(offset, length);
    options.signal?.throwIfAborted();
    metadata += length;
    return bytes.slice();
  };
  const entries = (count: number): void => {
    if (count > maximum.entries - tableEntries) {
      throw new FormatError("budget-exceeded", "QCOW2 table entry limit exceeded.");
    }
    tableEntries += count;
  };
  const prefix = createView(await header(0, 72));
  if (prefix.getUint32(0) !== 0x514649fb) throw invalid("QCOW2 magic mismatch.");
  const version = prefix.getUint32(4);
  if (version !== 2 && version !== 3) throw unsupported("QCOW2 supports only versions 2 and 3.");
  if (prefix.getBigUint64(8) !== 0n || prefix.getUint32(16) !== 0) {
    throw unsupported("QCOW2 backing files are unsupported.");
  }
  const clusterBits = prefix.getUint32(20);
  if (clusterBits < 9 || clusterBits > 21) {
    throw unsupported("QCOW2 cluster size is outside the 512-byte to 2-MiB profile.");
  }
  const clusterSize = 2 ** clusterBits, cluster = BigInt(clusterSize);
  const size = toSafeInteger(prefix.getBigUint64(24), `QCOW2 ${"guest size"}`);
  if (size > maximum.guest) throw new FormatError("budget-exceeded", "QCOW2 guest size limit exceeded.");
  if (prefix.getUint32(32) !== 0) throw unsupported("QCOW2 encryption is unsupported.");
  const l1Size = prefix.getUint32(36), l1Offset = toSafeInteger(prefix.getBigUint64(40), `QCOW2 ${"L1 offset"}`);
  const refcountOffset = toSafeInteger(prefix.getBigUint64(48), `QCOW2 ${"refcount offset"}`),
    refcountClusters = prefix.getUint32(56);
  if (prefix.getUint32(60) !== 0 || prefix.getBigUint64(64) !== 0n) {
    throw unsupported("QCOW2 internal snapshots are unsupported.");
  }
  const first = createView(await header(0, clusterSize));
  for (let at = 0; at < 72; at++) {
    if (first.getUint8(at) !== prefix.getUint8(at)) throw invalid("QCOW2 header changed while opening.");
  }
  let headerLength = 72;
  if (version === 3) {
    for (const offset of [72, 80, 88]) {
      if (first.getBigUint64(offset) !== 0n) {
        throw unsupported("QCOW2 feature masks are outside the standalone profile.");
      }
    }
    if (first.getUint32(96) !== 4) throw unsupported("QCOW2 requires 16-bit refcount entries in this profile.");
    headerLength = first.getUint32(100);
    if (headerLength !== 104 && headerLength !== 112) {
      throw unsupported("QCOW2 header length is outside the known profile.");
    }
    if (headerLength === 112) {
      for (let at = 104; at < 112; at++) {
        if (first.getUint8(at) !== 0) throw unsupported("QCOW2 additional fields are unsupported.");
      }
    }
  }
  // Extension padding has no universal zero-byte requirement. Its extent, not
  // an invented padding value, is validated. Unknown extensions are a profile refusal.
  let extension = headerLength, terminated = false;
  const extensionTypes = new Set<number>();
  while (extension <= clusterSize - 8) {
    const type = first.getUint32(extension), length = first.getUint32(extension + 4);
    extension += 8;
    if (type === 0) {
      if (length !== 0) throw invalid("QCOW2 extension terminator has data.");
      terminated = true;
      break;
    }
    if (extensionTypes.has(type)) throw invalid("QCOW2 duplicate header extension.");
    extensionTypes.add(type);
    const padded = toSafeInteger((BigInt(length) + 7n) / 8n * 8n, `QCOW2 ${"extension size"}`);
    if (padded > clusterSize - extension) throw invalid("QCOW2 extension exceeds the first cluster.");
    if (type !== 0x6803f857) throw unsupported("QCOW2 header extension is outside the known profile.");
    if (length % 48 !== 0) throw invalid("QCOW2 feature-name table has incomplete records.");
    for (let at = extension; at < extension + length; at += 48) {
      if (first.getUint8(at) > 2 || first.getUint8(at + 1) > 63) throw invalid("QCOW2 invalid feature-name record.");
    }
    extension += padded;
  }
  if (!terminated) throw invalid("QCOW2 header extensions lack a terminator.");
  /** Protect an allocation role while requiring only its actual serialized bytes.
   * L1 alone may protect padding beyond physical EOF; other roles require the full extent.
   */
  const extent = (offset: number, length: number, role: string, storedLength = length): ExtentType => {
    if (offset % clusterSize !== 0) throw invalid(`QCOW2 ${role} is not cluster aligned.`);
    if (offset > physicalSize || storedLength > physicalSize - offset) {
      throw invalid(`QCOW2 ${role} exceeds the physical source.`);
    }
    return {
      start: offset,
      end: toSafeInteger(BigInt(offset) + BigInt(length), `QCOW2 ${"protected extent end"}`),
      role,
    };
  };
  const rounded = (length: bigint): number =>
    toSafeInteger((length + cluster - 1n) / cluster * cluster, `QCOW2 ${"rounded extent"}`);
  const roles: ExtentType[] = [extent(0, clusterSize, "header")];
  const l1Bytes = toSafeInteger(BigInt(l1Size) * 8n, `QCOW2 ${"L1 length"}`);
  if ((BigInt(size) + cluster - 1n) / cluster > BigInt(l1Size) * (cluster / 8n)) {
    throw invalid("QCOW2 L1 table does not cover the guest size.");
  }
  if (l1Bytes === 0 && l1Offset !== 0) throw invalid("QCOW2 empty L1 table has an offset.");
  // Only serialized L1 entries must exist physically. A valid all-hole image
  // can end after its last entry. Protect the rounded allocation role without
  // inventing stored padding or reading beyond physical EOF.
  if (l1Bytes) roles.push(extent(l1Offset, rounded(BigInt(l1Bytes)), "L1", l1Bytes));
  entries(l1Size);
  const l1 = createView(await header(l1Offset, l1Bytes));
  const refcountBytes = toSafeInteger(BigInt(refcountClusters) * cluster, `QCOW2 ${"refcount table length"}`);
  if (!refcountBytes && refcountOffset !== 0) throw invalid("QCOW2 empty refcount table has an offset.");
  if (refcountBytes) roles.push(extent(refcountOffset, refcountBytes, "refcount table"));
  entries(refcountBytes / 8);
  const refcounts = createView(await header(refcountOffset, refcountBytes));
  const refcountBlocks = new Set<number>();
  for (let at = 0; at < refcountBytes; at += 8) {
    const value = refcounts.getBigUint64(at);
    if ((value & 511n) !== 0n) throw invalid("QCOW2 refcount table has reserved bits.");
    if (value === 0n) continue;
    const offset = toSafeInteger(value, `QCOW2 ${"refcount block offset"}`);
    if (refcountBlocks.has(offset)) throw invalid("QCOW2 aliased refcount-block roles are unsupported.");
    if (refcountBlocks.size >= maximum.refcounts) {
      throw new FormatError("budget-exceeded", "QCOW2 refcount-block limit exceeded.");
    }
    refcountBlocks.add(offset);
    roles.push(extent(offset, clusterSize, "refcount block"));
  }
  const tables = new Map<number, DataView>();
  for (let index = 0; index < l1Size; index++) {
    const value = l1.getBigUint64(index * 8);
    if ((value & ~(offsetMask | copiedMask)) !== 0n) throw invalid("QCOW2 L1 entry has reserved bits.");
    const offset = toSafeInteger(value & offsetMask, `QCOW2 ${"L2 offset"}`);
    if (offset === 0) {
      if (value !== 0n) throw invalid("QCOW2 absent L2 table has a copied hint.");
      continue;
    }
    if (tables.has(offset)) continue;
    if (tables.size >= maximum.l2) throw new FormatError("budget-exceeded", "QCOW2 L2-table limit exceeded.");
    roles.push(extent(offset, clusterSize, "L2"));
    entries(clusterSize / 8);
    const table = createView(await header(offset, clusterSize));
    for (let at = 0; at < clusterSize; at += 8) {
      const descriptor = table.getBigUint64(at);
      if ((descriptor & (1n << 62n)) !== 0n) throw unsupported("QCOW2 compressed clusters are unsupported.");
      if ((descriptor & ~(offsetMask | copiedMask | 1n)) !== 0n) throw invalid("QCOW2 L2 entry has reserved bits.");
      if (version === 2 && (descriptor & 1n) !== 0n) throw invalid("QCOW2 version 2 has an explicit-zero bit.");
      const dataOffset = toSafeInteger(descriptor & offsetMask, `QCOW2 ${"data offset"}`);
      if (!dataOffset && (descriptor & copiedMask) !== 0n) {
        throw invalid("QCOW2 host offset zero with copied hint requires external data.");
      }
      if (dataOffset) extent(dataOffset, clusterSize, "data cluster");
    }
    tables.set(offset, table);
  }
  // Sort once; lookup of a payload cluster uses binary search rather than an
  // unbounded table-by-table metadata overlap scan. Shared L2 references are deduplicated.
  roles.sort((a, b) => a.start - b.start);
  for (let index = 1; index < roles.length; index++) {
    if (roles[index]!.start < roles[index - 1]!.end) throw invalid("QCOW2 conflicting metadata roles overlap.");
  }
  const dataExtent = (offset: number): void => {
    let low = 0, high = roles.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (roles[middle]!.end <= offset) low = middle + 1;
      else high = middle;
    }
    if (low < roles.length && roles[low]!.start < offset + clusterSize) {
      throw invalid("QCOW2 payload overlaps metadata.");
    }
  };
  for (const table of tables.values()) {
    for (let at = 0; at < clusterSize; at += 8) {
      const offset = toSafeInteger(table.getBigUint64(at) & offsetMask, `QCOW2 ${"data offset"}`);
      if (offset) dataExtent(offset);
    }
  }
  options.signal?.throwIfAborted();
  return Object.freeze(
    new Image({
      source,
      signal: options.signal,
      ledgers,
      local,
      opening,
      version,
      size,
      clusterSize,
      headerLength,
      l1,
      tables,
      refcountBlocks: refcountBlocks.size,
      segments: maximum.segments,
      work: budget.inspect(),
    }),
  );
}
