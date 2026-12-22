/** Deterministic plaintext with a stored first block and genuine cross-block matches. @module */
export function linkedWritePlain(): Uint8Array<ArrayBuffer> {
  const block = 65536;
  const bytes = new Uint8Array(4 * block + 137);
  let state = 0x174de612;
  const first = bytes.subarray(0, block);
  for (let i = 0; i < first.length; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    first[i] = state;
  }
  // Rotate by one byte per block so the matching position is within the 65535-byte offset.
  for (let i = 1; i < 4; i++) {
    bytes.set(first.subarray(i), i * block);
    bytes.set(first.subarray(0, i), (i + 1) * block - i);
  }
  bytes.set(first.subarray(47, 184), 4 * block);
  return bytes;
}
