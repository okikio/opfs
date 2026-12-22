/** Buffered XAR selection and receipt parsing for foreign hosts. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError } from "../format/error.ts";
import type { XarChecksumStatusType } from "../archive/xar/types.ts";

/** A buffered selection and the independent integrity status of each scope. */
export interface XarSelectionType {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly packedBytes: number;
  readonly decodedBytes: number;
  readonly archived: XarChecksumStatusType;
  readonly extracted: XarChecksumStatusType;
}

/** Read an exact decoded range for a UTF-8 archive path. */
export type XarRead = (
  archive: Uint8Array,
  path: string,
  offset: number,
  length: number,
  options?: { readonly verify?: boolean },
) => XarSelectionType;

/** Maximum decoded bytes returned by one buffered foreign call. */
export const maxXarBufferedOutputBytes = 16 * 1024 * 1024;

/** Admit caller inputs before allocating output or crossing the ABI. */
export function admitXar(archive: Uint8Array, path: string, offset: number, length: number) {
  if (!isBytes(archive)) throw new TypeError("XAR archive must be readable bytes.");
  if (typeof path !== "string" || !path.length || /\p{Surrogate}/u.test(path)) {
    throw new TypeError("XAR path must be a nonempty Unicode string.");
  }
  if (
    !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0 ||
    !Number.isSafeInteger(offset + length)
  ) throw new RangeError("Invalid XAR member range.");
  const bytes = toView(archive);
  if (bytes.length > 64 * 1024 * 1024 || path.length > 4096 || length > maxXarBufferedOutputBytes) {
    throw new FormatError("budget-exceeded", "XAR selection exceeds the buffered profile.");
  }
  const key = new TextEncoder().encode(path);
  if (key.length > 4096) throw new FormatError("budget-exceeded", "XAR path exceeds the UTF-8 byte limit.");
  return { bytes, key };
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
