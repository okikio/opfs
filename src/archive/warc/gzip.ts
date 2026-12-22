/** Compatibility helpers for gzip member ranges and byte signatures. @module */
import type { FormatBudget } from "../../format/budget.ts";
import { createMemberReader } from "./member.ts";
/** Bytes read per source request while scanning or decoding. */
const CHUNK = 64 * 1024;

/** The smallest gzip member: 10-byte header, 2-byte empty DEFLATE block, 8-byte trailer. */
export const MIN_MEMBER = 20;

/** Returns whether the bytes start with the gzip magic and the DEFLATE method. */
export function isGzip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 0x08;
}

/**
 * Returns the first offset at or after `from` that starts with `1f 8b 08`,
 * or `size` when there is none.
 *
 * Reads overlap by 2 bytes so a magic split across two requests is found.
 */
export async function findMember(budget: FormatBudget, size: number, from: number): Promise<number> {
  let offset = from;
  while (offset + 3 <= size) {
    const bytes = await budget.read(offset, Math.min(CHUNK, size - offset));
    for (let at = 0; at + 3 <= bytes.length; at++) {
      if (isGzip(bytes.subarray(at))) return offset + at;
    }
    if (offset + bytes.length >= size) break;
    offset += bytes.length - 2;
  }
  return size;
}

/** Selected plaintext, total expansion, and terminal bytes from one bounded GZIP member. */
export interface InflateType {
  /** The selected decoded interval, clipped to the member's decoded length. */
  readonly bytes: Uint8Array;
  /** Total decoded bytes, including discarded bytes. */
  readonly size: number;
  /** Up to four terminal bytes, right-aligned for WARC separator checks. */
  readonly tail: Uint8Array;
}

/** Read a known gzip extent and reject trailing bytes or another member. */
export async function inflate(
  budget: FormatBudget,
  start: number,
  end: number,
  from: number,
  take: number,
): Promise<InflateType | undefined> {
  const result = await createMemberReader(budget)(start, end, { from, take });
  return result?.end === end ? result.member : undefined;
}

/** Locate the end of the member at start by consuming its DEFLATE blocks and trailer once. */
export function scanMember(
  budget: FormatBudget,
  size: number,
  start: number,
  take: number,
): Promise<{ readonly end: number; readonly member: InflateType } | undefined> {
  return createMemberReader(budget)(start, size, { take });
}
