/** Deterministic plaintext to reproduce the independent liblzo2 fixtures. @module */
import { randomBytes } from "../codec.ts";

export function lzoCases() {
  const prefix = randomBytes(256, 1047);
  const distant = new Uint8Array(40640).fill(82);
  distant.set(prefix);
  distant.set(prefix, 40200);
  const pattern = new TextEncoder().encode("streaming LZO overlap with recurring bytes\0");
  const repeated = Uint8Array.from({ length: 1 << 18 }, (_, at) => pattern[at % pattern.length]!);
  return {
    empty: { mode: "fast", input: new Uint8Array() },
    tiny: { mode: "fast", input: Uint8Array.of(0, 128, 255) },
    literal: { mode: "fast", input: randomBytes(257, 1091) },
    repeated: { mode: "fast", input: repeated },
    distant: { mode: "dense", input: distant },
  };
}
