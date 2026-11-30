/** UDF descriptor field readers, partition addressing and extent copies. @module */
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import { toSafeInteger } from "../../format/budget.ts";
import type { FormatBudget, FormatLedger } from "../../format/budget.ts";
import type { UdfExtentType } from "./types.ts";

/** One checked direct-entry ICB; shared by file aliases without following a second path. */
export interface FileType {
  readonly size: number;
  readonly kind: "file" | "directory";
  readonly allocation: "short" | "long";
  readonly extents: readonly UdfExtentType[];
  readonly descriptorBytes: number;
}

/** Source reservations precede selected-buffer allocation; actual reads consume local
 * credits while FormatBudget still records their real work and checks per-call limits.
 * Credits belong to one serial operation and are never shared across concurrent reads. */
export function admission(target: FormatLedger): {
  ledger: FormatLedger;
  reserve(sourceBytes: number, requests: number): void;
} {
  const credit = { sourceBytes: 0, requests: 0 };
  return {
    ledger: {
      reserve(kind, count) {
        if ((kind === "sourceBytes" || kind === "requests") && count <= credit[kind]) credit[kind] -= count;
        else target.reserve(kind, count);
      },
      inspect: () => target.inspect(),
    },
    reserve(sourceBytes, requests) {
      target.reserve("sourceBytes", sourceBytes);
      target.reserve("requests", requests);
      credit.sourceBytes += sourceBytes;
      credit.requests += requests;
    },
  };
}

/** CRC-ITU-T with initial zero, most-significant bit first. No table or module cache is retained. */
export function crc16(bytes: Uint8Array): number {
  let state = 0;
  for (const byte of bytes) {
    state ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) state = ((state << 1) ^ (state & 0x8000 ? 0x1021 : 0)) & 0xffff;
  }
  return state;
}
/** Returns the byte offset of a 2048-byte block, and fails when the extent goes past `maximum`. */
export function bytesOf(block: number, length: number, maximum: number): number {
  const offset = BigInt(block) * 2048n;
  if (offset + BigInt(length) > BigInt(maximum)) throw invalid("UDF extent exceeds its enclosing volume or partition.");
  return toSafeInteger(offset, "UDF integer");
}
/** Fails when a reserved field has a byte that is not zero. */
export function zeros(bytes: Uint8Array, label: string): void {
  if (bytes.some((byte) => byte !== 0)) throw invalid(`UDF ${label} must contain zero bytes.`);
}
/** Decodes bytes as Latin-1, one character per byte. */
export function decodeLatin1(bytes: Uint8Array): string {
  return String.fromCharCode(...bytes);
}
/** Check location in the descriptor's own coordinate system (volume sector or partition block).
 * An ECMA descriptor may omit its CRC; this strict inspection profile instead requires
 * CRC coverage through every interpreted byte before accepting metadata authority. */
export function tag(bytes: Uint8Array, location: number, minimum: number, expected?: number): number {
  if (bytes.length < 16 || minimum < 16 || minimum > bytes.length) throw invalid("UDF descriptor is truncated.");
  const data = createView(bytes);
  let sum = 0;
  for (let at = 0; at < 16; at++) if (at !== 4) sum += bytes[at]!;
  if ((sum & 255) !== bytes[4]) throw new FormatError("checksum-mismatch", "UDF descriptor tag checksum mismatch.");
  if (data.getUint16(2, true) !== 2) throw unsupported("UDF descriptor version must be 2 in this 1.02 profile.");
  if (bytes[5] !== 0 || data.getUint32(12, true) !== location) {
    throw invalid("UDF reserved tag byte or tag location differs.");
  }
  const length = data.getUint16(10, true);
  if (length > bytes.length - 16 || length < minimum - 16) {
    throw invalid("UDF descriptor CRC does not cover interpreted fields.");
  }
  if (crc16(bytes.subarray(16, 16 + length)) !== data.getUint16(8, true)) {
    throw new FormatError("checksum-mismatch", "UDF descriptor body CRC16 mismatch.");
  }
  const id = data.getUint16(0, true);
  if (expected !== undefined && id !== expected) {
    throw unsupported(`UDF descriptor ${id} is unsupported here; expected ${expected}.`);
  }
  return id;
}
/** Only OSTA CS0 is decoded. Names stay literal components and never become host paths. */
export function nameOf(bytes: Uint8Array): string {
  const mode = bytes[0];
  if (mode !== 8 && mode !== 16) throw unsupported("UDF name must use OSTA compressed Unicode 8 or 16.");
  if (bytes.length < 2 || (mode === 16 && bytes.length % 2 !== 1)) {
    throw invalid("UDF compressed Unicode name is truncated.");
  }
  let result = "";
  for (let at = 1; at < bytes.length; at += mode === 8 ? 1 : 2) {
    const code = mode === 8 ? bytes[at]! : bytes[at]! * 256 + bytes[at + 1]!;
    if (code === 0 || code === 47 || code >= 0xd800 && code <= 0xdfff) {
      throw invalid("UDF name contains NUL, separator or surrogate.");
    }
    result += String.fromCharCode(code);
  }
  return result;
}
/** Checks that a charspec is OSTA CS0, the only character set that this reader supports. */
export function charspec(bytes: Uint8Array): void {
  if (bytes.length !== 64 || bytes[0] !== 0 || decodeLatin1(bytes.subarray(1, 24)) !== "OSTA Compressed Unicode") {
    throw unsupported("UDF character set must be OSTA CS0.");
  }
  zeros(bytes.subarray(24), "character-set padding");
}
/** Checks that a domain identifier is `*OSTA UDF Compliant`. */
export function domain(bytes: Uint8Array): void {
  if (bytes.length !== 32 || bytes[0] !== 0 || decodeLatin1(bytes.subarray(1, 20)) !== "*OSTA UDF Compliant") {
    throw unsupported("UDF domain is not OSTA UDF Compliant.");
  }
  zeros(bytes.subarray(20, 24), "domain identifier padding");
  if (createView(bytes).getUint16(24, true) !== 0x0102) {
    throw unsupported("Only the UDF 1.02 domain revision is supported.");
  }
}
/** Combines two optional signals into one that aborts when either aborts. */
export function signals(left: AbortSignal | undefined, right: AbortSignal | undefined): AbortSignal | undefined {
  return left && right ? AbortSignal.any([left, right]) : left ?? right;
}

/** Byte position and length of the one physical partition; long addresses are relative to it. */
export interface AreaType {
  readonly offset: number;
  readonly length: number;
}

/** Returns the absolute byte offset of `length` bytes at partition `block`; fails outside the partition. */
export function rangeOf(area: AreaType, block: number, length: number): number {
  return area.offset + bytesOf(block, length, area.length);
}

/** Long allocation addresses refer to partition-map indices, not partition numbers. */
export function addressOf(area: AreaType, bytes: Uint8Array, at: number): { block: number; length: number } {
  if (at + 16 > bytes.length) throw invalid("UDF long allocation address is truncated.");
  const data = createView(bytes);
  const length = data.getUint32(at, true);
  if (length >>> 30 || data.getUint16(at + 8, true) !== 0) {
    throw unsupported("UDF long address requires recorded extent in its sole partition map.");
  }
  const block = data.getUint32(at + 4, true);
  rangeOf(area, block, length);
  return { block, length };
}

/** Reads intersecting physical intervals only; no descriptor or payload extent is followed by a name. */
export async function copy(
  file: Pick<FileType, "extents">,
  offset: number,
  length: number,
  budget: FormatBudget,
  admitted: ReturnType<typeof admission>,
  signal: AbortSignal | undefined,
): Promise<Uint8Array> {
  let sourceBytes = 0;
  let requests = 0;
  let position = 0;
  for (const extent of file.extents) {
    const count = Math.min(offset + length, position + extent.length) - Math.max(offset, position);
    if (count > 0) {
      sourceBytes += count;
      requests++;
    }
    position += extent.length;
  }
  const previous = budget.inspect();
  if (
    sourceBytes > budget.limits.maxSourceBytes - previous.sourceBytes ||
    requests > budget.limits.maxRequests - previous.requests
  ) {
    throw new FormatError("budget-exceeded", "UDF selected source/request cost exceeds policy.");
  }
  signal?.throwIfAborted();
  admitted.reserve(sourceBytes, requests);
  signal?.throwIfAborted();
  const output = new Uint8Array(length);
  let logical = 0;
  for (const extent of file.extents) {
    const begin = Math.max(offset, logical);
    const end = Math.min(offset + length, logical + extent.length);
    if (end > begin) output.set(await budget.read(extent.offset + begin - logical, end - begin), begin - offset);
    logical += extent.length;
  }
  return output;
}
