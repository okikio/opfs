/** Buffered XAR selection and receipt parsing for foreign hosts. @module */
import { isBytes, toView } from "../bytes.ts";
import type { ByteSource } from "../source.ts";
import { FormatError } from "../format/error.ts";
import type { XarChecksumStatusType, XarChecksumType, XarEntryType, XarExtentType } from "../archive/xar/types.ts";
import { toHex } from "./mod.ts";

/** A buffered selection and the independent integrity status of each scope. */
export interface XarSelectionType {
  /** Owned selection of the decoded member. */
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** Compressed payload bytes the selection read. */
  readonly packedBytes: number;
  /** Uncompressed payload bytes decoded, including bytes outside the returned range. */
  readonly decodedBytes: number;
  /** Verification evidence for the stored member payload. */
  readonly archived: XarChecksumStatusType;
  /** Verification evidence for the decoded member payload. */
  readonly extracted: XarChecksumStatusType;
}

/** Explicitly select an extended attribute instead of the file body. */
export interface XarTargetOptionsType {
  /** Verify declared member checksums when true. Defaults to true. */
  readonly verify?: boolean;
  /** Name of an extended attribute to read in place of the main payload. */
  readonly attribute?: string;
}

/** Read an exact decoded range for a UTF-8 archive path. */
export type XarRead = (
  archive: Uint8Array,
  path: string,
  offset: number,
  length: number,
  options?: XarTargetOptionsType,
) => XarSelectionType;

/** Maximum decoded bytes returned by one buffered foreign call. */
export const maxXarBufferedOutputBytes = 16 * 1024 * 1024;
const maxXarBufferedInputBytes = 64 * 1024 * 1024;
/** Maximum verified index packet width in the foreign ABI. */
export const maxXarIndexBytes = 8 * 1024 * 1024;

/** Admit caller inputs before allocating output or crossing the ABI. */
export function admitXar(
  archive: Uint8Array,
  path: string,
  offset: number,
  length: number,
  options?: XarTargetOptionsType,
) {
  const attribute = options?.attribute;
  return {
    bytes: admitXarIndex(archive),
    ...xarTarget(path, offset, length, attribute),
    flags: xarFlags(options?.verify, attribute !== undefined),
  };
}

/** A stable archive snapshot with an exact synchronous positional reader. */
export interface XarSourceAtType {
  /** Snapshot length, represented as a nonnegative safe integer. */
  readonly size: number;
  /** Return exactly length bytes at the requested absolute archive offset, or throw. */
  read(offset: number, length: number): Uint8Array;
}

/** Read a named range without materializing the archive. The source remains caller-owned. */
export type XarReadAt = (
  source: XarSourceAtType,
  path: string,
  offset: number,
  length: number,
  options?: XarTargetOptionsType,
) => XarSelectionType;

/** Inspect a verified index without reading any member payload. */
export type XarIndexAt = (source: XarSourceAtType) => XarIndexType;

/** Capture the chosen source protocol and validate each returned byte span. */
export function xarSourceAt(source: XarSourceAtType) {
  const { size, read } = source;
  if (!Number.isSafeInteger(size) || size < 0) throw new RangeError("Invalid XAR positional source length.");
  if (typeof read !== "function") throw new TypeError("XAR positional source requires a synchronous reader.");
  return {
    size,
    read(offset: number, length: number): Uint8Array {
      const result = read.call(source, offset, length);
      if (!isBytes(result)) throw new TypeError("XAR positional reader must return bytes.");
      const bytes = toView(result);
      if (bytes.length !== length) throw new RangeError("XAR positional reader returned a short or oversized span.");
      return bytes;
    },
  };
}

/** Validate a logical path, optional opaque attribute name and decoded range. */
export function xarTarget(path: string, offset: number, length: number, attribute?: string) {
  if (typeof path !== "string" || !path.length || path.includes("\0") || /\p{Surrogate}/u.test(path)) {
    throw new TypeError("XAR path must be a nonempty Unicode string without NUL.");
  }
  if (
    attribute !== undefined &&
    (typeof attribute !== "string" || !attribute.length || attribute.includes("\0") || /\p{Surrogate}/u.test(attribute))
  ) throw new TypeError("XAR attribute must be a nonempty Unicode string without NUL.");
  if (
    !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 ||
    !Number.isSafeInteger(offset + length)
  ) throw new RangeError("Invalid XAR member range.");
  if (path.length > 4096 || (attribute?.length ?? 0) > 4096 || length > maxXarBufferedOutputBytes) {
    throw new FormatError("budget-exceeded", "XAR selection exceeds the buffered profile.");
  }
  const text = attribute === undefined ? path : `${path}\0${attribute}`;
  const key = new TextEncoder().encode(text);
  if (key.length > 4096) {
    const separator = key.indexOf(0);
    if (separator === -1 || separator > 4096 || key.length - separator - 1 > 4096) {
      throw new FormatError("budget-exceeded", "XAR path or attribute exceeds the UTF-8 byte limit.");
    }
  }
  return { text, key };
}

/** Encode the checksum policy and explicit attribute selector extension. */
export function xarFlags(verify: boolean | undefined, attributes: boolean): number {
  return Number(verify === false) | (attributes ? 2 : 0);
}

/** One member range in a native batch. Results follow this request order. */
export interface XarBatchItemType {
  /** Archive path used to select the member. */
  readonly path: string;
  /** Name of an extended attribute to read in place of the main payload. */
  readonly attribute?: string;
  /** Zero-based byte offset in the decoded member or stream. */
  readonly offset: number;
  /** Number of decoded bytes to return after the offset. */
  readonly length: number;
}

/** Read native member ranges on one to four lanes. A failure rejects the whole batch. */
export type XarBatchRead = (
  archive: Uint8Array,
  items: readonly XarBatchItemType[],
  options?: { readonly verify?: boolean; readonly workers?: number },
) => XarSelectionType[];

/** Read an ordered batch through a single synchronous source on the calling thread. */
export type XarBatchReadAt = (
  source: XarSourceAtType,
  items: readonly XarBatchItemType[],
  options?: { readonly verify?: boolean },
) => XarSelectionType[];

/** Pull exact ranges from a stable asynchronous snapshot and return an owned ordered batch. */
export type XarBatchReadSource = (
  source: ByteSource,
  items: readonly XarBatchItemType[],
  options?: { readonly verify?: boolean; readonly signal?: AbortSignal },
) => Promise<XarSelectionType[]>;

/** Admit the buffered archive and the caller's requested parallelism. */
export function admitXarBatch(
  archive: Uint8Array,
  items: readonly XarBatchItemType[],
  options: Parameters<XarBatchRead>[2],
) {
  const bytes = admitXarIndex(archive);
  const workers = options?.workers ?? 1;
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("XAR batches require 1 to 4 workers.");
  }
  return { bytes, workers, ...packXarBatch(items, options) };
}

/** Capture exact paths and bounded output lengths before crossing a host boundary. */
export function admitXarBatchItems(items: readonly XarBatchItemType[]) {
  if (!Array.isArray(items)) throw new TypeError("XAR batch selections must be an array.");
  const count = items.length;
  if (!Number.isInteger(count) || count < 1 || count > 64) {
    throw new RangeError("XAR batches require 1 to 64 selections.");
  }
  const selections = [];
  let width = 4;
  let payload = 0;
  for (let i = 0; i < count; i++) {
    const { path, offset, length, attribute } = items[i]!;
    const { key } = xarTarget(path, offset, length, attribute);
    if (length > maxXarBufferedOutputBytes - payload) {
      throw new FormatError("budget-exceeded", "XAR batch output exceeds the buffered profile.");
    }
    selections.push({ path, key, offset, length, ...(attribute === undefined ? {} : { attribute }) });
    width += 16 + key.length;
    payload += length;
  }
  return { selections, width, payload };
}

/** Encode the admitted selections in the native batch packet. */
export function packXarBatch(items: readonly XarBatchItemType[], options: Parameters<XarBatchReadAt>[2]) {
  const { selections, width, payload } = admitXarBatchItems(items);
  const count = selections.length;
  const request = new Uint8Array(width);
  const view = new DataView(request.buffer);
  view.setUint32(0, count, true);
  let at = 4;
  for (const { key, offset, length } of selections) {
    view.setBigUint64(at, BigInt(offset), true);
    view.setUint32(at + 8, length, true);
    view.setUint32(at + 12, key.length, true);
    request.set(key, at + 16);
    at += 16 + key.length;
  }
  return {
    request,
    flags: xarFlags(options?.verify, selections.some(({ attribute }) => attribute !== undefined)),
    capacity: payload + count * xarReceiptBytes,
    lengths: selections.map(({ length }) => length),
  };
}

/** Validate and copy each result so it can be transferred independently. */
export function xarBatchSelections(
  packet: Uint8Array,
  lengths: readonly number[],
  capacity: number,
): XarSelectionType[] {
  if (packet.length !== capacity) throw new Error("XAR batch returned an invalid packet length.");
  let at = 0;
  return lengths.map((length) => {
    const start = at + xarReceiptBytes;
    const record = packet.subarray(at, start);
    at = start + length;
    return xarSelection(0, record, new Uint8Array(packet.subarray(start, at)));
  });
}

/** Verified buffered TOC metadata, independent of subsequent member reads. */
export interface XarIndexType {
  /** Absolute source offset where the XAR heap begins. */
  readonly heapOffset: number;
  /** Compressed and decoded byte sizes of the table of contents. */
  readonly toc: {
    readonly checksum: "none" | "sha1" | "sha256" | "sha512";
    readonly status: "not-provided" | "verified";
  };
  /** Entries described by the decoded table of contents, in archive order. */
  readonly entries: readonly XarEntryType[];
}

/** Index an immutable archive snapshot. */
export type XarIndex = (archive: Uint8Array) => XarIndexType;

/** Apply the same bounds before copying the archive to a foreign host. */
export function admitXarIndex(archive: Uint8Array): Uint8Array {
  if (!isBytes(archive)) throw new TypeError("XAR archive must be readable bytes.");
  const bytes = toView(archive);
  if (bytes.length > maxXarBufferedInputBytes) {
    throw new FormatError("budget-exceeded", "XAR archive exceeds the buffered profile.");
  }
  return bytes;
}

/** Admit a reported packet size before allocating a destination. */
export function xarIndexSize(status: number): number {
  if (status < 0) checkXarStatus(status);
  if (!Number.isInteger(status) || status < 20 || status > maxXarIndexBytes) {
    throw new TypeError("XAR binding returned an invalid index size.");
  }
  return status;
}

/** Decode a version-one XARI packet without retaining any views on foreign memory. */
export function xarIndex(packet: Uint8Array): XarIndexType {
  xarIndexSize(packet.byteLength);
  const view = new DataView(packet.buffer, packet.byteOffset, packet.byteLength);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let offset = 0;
  const invalid = () => new TypeError("XAR binding returned an invalid index packet.");
  function take(width: number): number {
    if (width > packet.length - offset) throw invalid();
    const start = offset;
    offset += width;
    return start;
  }
  function u32(): number {
    return view.getUint32(take(4), true);
  }
  function u64(): number {
    const value = Number(view.getBigUint64(take(8), true));
    if (!Number.isSafeInteger(value)) {
      throw new FormatError("unsupported-profile", "XAR extent exceeds the exact JavaScript number range.");
    }
    return value;
  }
  function field(): Uint8Array {
    const width = u32();
    const start = take(width);
    return packet.subarray(start, start + width);
  }
  function digest(): XarChecksumType | undefined {
    const algorithm = decoder.decode(field());
    return algorithm ? { algorithm, hex: toHex(field()) } : undefined;
  }
  function data(): { extent: XarExtentType; checksums: NonNullable<XarEntryType["checksums"]> } {
    const extent = { offset: u64(), length: u64(), size: u64(), encoding: decoder.decode(field()) };
    const archived = digest(), extracted = digest();
    return { extent, checksums: { ...(archived && { archived }), ...(extracted && { extracted }) } };
  }
  if (view.getUint32(take(4)) !== 0x58415249 || u32() !== 1) throw invalid();
  const algorithm = u32();
  const checksum = (["none", "sha1", undefined, "sha256", "sha512"] as const)[algorithm];
  if (checksum === undefined) throw invalid();
  const heapOffset = u32(), count = u32();
  if (count > 10_000) throw invalid();
  const entries: XarEntryType[] = [];
  for (let id = 0; id < count; id++) {
    const fileId = decoder.decode(field()), path = decoder.decode(field()), type = decoder.decode(field());
    const present = u32();
    if (present > 1) throw invalid();
    const member = present ? data() : undefined;
    const attributes = [];
    const attributesCount = u32();
    for (let at = 0; at < attributesCount; at++) {
      const name = decoder.decode(field());
      attributes.push({ name, ...data() });
    }
    entries.push({
      id,
      fileId,
      path,
      type,
      ...(member && { data: member.extent, checksums: member.checksums }),
      attributes,
    });
  }
  if (offset !== packet.length) throw invalid();
  return { heapOffset, toc: { checksum, status: checksum === "none" ? "not-provided" : "verified" }, entries };
}

/** Size of the fixed little-endian foreign receipt. */
export const xarReceiptBytes = 16;

/** Translate foreign statuses without wrapping other host failures. */
export function checkXarStatus(status: number): void {
  switch (status) {
    case 0:
      return;
    case -2:
      throw new RangeError("XAR range lies outside the selected member.");
    case -3:
      throw new Error("XAR native operation could not finish.");
    case -4:
      throw new FormatError("budget-exceeded", "XAR decoding exceeded the buffered profile.");
    case -5:
      throw new FormatError("invalid-archive", "Malformed XAR framing or index.");
    case -6:
      throw new FormatError("checksum-mismatch", "XAR TOC or member checksum did not match.");
    case -7:
      throw new FormatError("unsupported-profile", "XAR encoding, archive profile, or entry type is unsupported.");
    case -8:
      throw new RangeError("XAR member path was not found.");
    case -9:
      throw new Error("XAR positional source could not fill the requested span.");
    default:
      throw new Error(`XAR binding returned unexpected status ${status}.`);
  }
}

/** Verify the receipt shape before exposing successful bytes. */
export function xarSelection(status: number, record: Uint8Array, bytes: Uint8Array<ArrayBuffer>): XarSelectionType {
  checkXarStatus(status);
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  if (record.length !== xarReceiptBytes || view.getUint32(8, true) !== bytes.length || view.getUint16(14) !== 0) {
    throw new Error("XAR binding returned an invalid receipt.");
  }
  return {
    bytes,
    packedBytes: view.getUint32(0, true),
    decodedBytes: view.getUint32(4, true),
    archived: checksum(record[12]!),
    extracted: checksum(record[13]!),
  };
}

/** Translate the ABI's three checksum status values. */
function checksum(status: number): XarChecksumStatusType {
  if (status === 0) return "not-provided";
  if (status === 1) return "pending";
  if (status === 2) return "verified";
  throw new Error("XAR binding returned an invalid checksum status.");
}
