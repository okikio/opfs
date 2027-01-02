/** Shared encoding for 7z integer fields and high-bit-first flags. @module */

/** Write a 7z variable-width unsigned integer. Callers admit safe integer extents first. */
export function writeNumber(value: number, byte: (value: number) => void): void {
  const wide = BigInt(value);
  let mask = 0x80;
  let prefix = 0;
  let count = 0;
  while (count < 8 && wide >= 1n << BigInt(7 * (count + 1))) {
    prefix |= mask;
    mask >>>= 1;
    count++;
  }
  byte(prefix | Number(wide >> BigInt(count * 8)));
  for (let index = 0; index < count; index++) byte(Number((wide >> BigInt(index * 8)) & 255n));
}

/** Pack flags from the high bit down, including explicitly false positions. */
export function mask(flags: readonly boolean[]): Uint8Array {
  const bytes = new Uint8Array(Math.ceil(flags.length / 8));
  for (const [index, flag] of flags.entries()) {
    if (flag) bytes[index >>> 3] = bytes[index >>> 3]! | (0x80 >>> (index & 7));
  }
  return bytes;
}
