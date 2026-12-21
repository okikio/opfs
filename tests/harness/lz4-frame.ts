/** Native CLI wire samples and independently reproducible plaintext. @module */
function sample(size: number): Uint8Array<ArrayBuffer> {
  let state = 0x1a53caf1;
  return Uint8Array.from({ length: size }, () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state;
  });
}

export function lz4Frames(text: string) {
  return text.trim().split("\n").map((row) => {
    const [profile, size, hex] = row.split("\t") as [string, string, string];
    const wire = Uint8Array.from(hex.match(/../gu) ?? [], (byte) => Number.parseInt(byte, 16));
    const length = Number(size);
    const period = sample(997);
    const plain = profile === "linked" || profile === "independent"
      ? Uint8Array.from({ length }, (_, at) => period[at % 997]!)
      : profile === "unchecked"
      ? new TextEncoder().encode("ordinary literal input")
      : sample(length);
    return { profile, wire, plain };
  });
}
