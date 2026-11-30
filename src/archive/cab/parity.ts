/** CAB block checksum. @module */

/** Mathematical CAB parity: little-endian full words, big-endian remainder, XOR the supplied seed. */
export function parity(bytes: Uint8Array, seed = 0): number {
  let sum = seed;
  let at = 0;
  for (; at + 4 <= bytes.length; at += 4) {
    sum ^= bytes[at]! | bytes[at + 1]! << 8 | bytes[at + 2]! << 16 | bytes[at + 3]! << 24;
  }
  let remainder = 0;
  for (; at < bytes.length; at++) remainder = remainder * 256 + bytes[at]!;
  return (sum ^ remainder) >>> 0;
}
