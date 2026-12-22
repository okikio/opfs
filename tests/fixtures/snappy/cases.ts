/** Plaintext corpus shared by the portable regression and the external libsnappy reader. @module */
import { randomBytes } from "../codec.ts";

const pattern = (length: number) => Uint8Array.from({ length }, (_, index) => 0x61 + index % 3);

export function snappyWriteCases(): { name: string; bytes: Uint8Array }[] {
  const mixed = new Uint8Array(2 * 65536 + 9);
  mixed.set(pattern(65536));
  mixed.set(randomBytes(65536, 1029), 65536);
  mixed.set(new TextEncoder().encode("123456789"), 2 * 65536);
  const cases = [{ name: "empty", bytes: new Uint8Array() }, { name: "mixed", bytes: mixed }];
  for (const length of [7, 8, 11, 64, 65, 67, 68, 127, 128, 255, 256, 65535, 65536, 65537]) {
    cases.push({ name: `repeat-${length}`, bytes: pattern(length) });
  }
  // Unique prefixes followed by a long repeat exercise the raw literal tag widths.
  for (const length of [59, 60, 61, 255, 256, 257, 8193]) {
    const bytes = new Uint8Array(length + 2048);
    bytes.set(randomBytes(length, 1091));
    cases.push({ name: `prefix-${length}`, bytes });
  }
  return cases;
}
