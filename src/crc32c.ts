/** Castagnoli CRC32C over an already admitted byte extent. */
export function checksum32c(bytes: Uint8Array): number {
  let register = 0xffffffff;
  for (const byte of bytes) {
    register ^= byte;
    for (let bit = 0; bit < 8; bit++) register = (register >>> 1) ^ ((register & 1) ? 0x82f63b78 : 0);
  }
  return (register ^ 0xffffffff) >>> 0;
}
