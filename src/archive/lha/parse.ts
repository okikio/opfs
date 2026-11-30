/** Small LHA helpers shared by the index and the reads. @module */
import type { FormatLedger } from "../../format/budget.ts";

/** Reflected CRC-16/ARC (polynomial 0xA001, initial zero), authored as a fixed eight-step byte recurrence. */
export function crc16(bytes: Uint8Array, state = 0, zero = -2): number {
  for (let at = 0; at < bytes.length; at++) {
    state ^= at === zero || at === zero + 1 ? 0 : bytes[at]!;
    for (let bit = 0; bit < 8; bit++) state = state & 1 ? (state >>> 1) ^ 0xa001 : state >>> 1;
  }
  return state;
}
/** Returns a DataView over exactly the bytes of the array. */
export function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
/** Combines two optional signals into one that aborts when either aborts. */
export function signalOf(left: AbortSignal | undefined, right: AbortSignal | undefined): AbortSignal | undefined {
  return left && right ? AbortSignal.any([left, right]) : left ?? right;
}
/** Each distinct aggregate owner is charged once. Reservations are not rolled back after later refusal. */
export function together(owners: readonly (FormatLedger | undefined)[]): FormatLedger {
  const unique = [...new Set(owners.filter((owner): owner is FormatLedger => owner !== undefined))];
  return {
    reserve(kind, count) {
      for (const owner of unique) owner.reserve(kind, count);
    },
    inspect: () => unique[0]!.inspect(),
  };
}
