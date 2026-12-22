/** Invert and verify an entropy-decoded BZip2 block before the caller can replay it. @module */
import { invalid } from "../../format/error.ts";

/** Inverse BWT emits the initial RLE representation; four equal bytes require a following count byte. */
export class Walker {
  readonly #table: Uint32Array;
  readonly #count: number;
  readonly #step: (count: number) => void;
  #position: number;
  #used = 0;
  #previous = -1;
  #run = 0;
  value = 0;
  constructor(table: Uint32Array, count: number, origin: number, step: (count: number) => void) {
    this.#table = table;
    this.#count = count;
    this.#position = table[origin]! >>> 8;
    this.#step = step;
  }
  next(): number {
    if (this.#used === this.#count) {
      if (this.#run === 4) throw invalid("BZip2 RLE count byte is missing.");
      return -1;
    }
    if (this.#position >= this.#count) throw invalid("BZip2 inverse BWT pointer exceeds its block.");
    this.#step(1);
    const packed = this.#table[this.#position]!;
    this.#position = packed >>> 8;
    this.#used++;
    const value = packed & 255;
    if (this.#run === 4) {
      this.value = this.#previous;
      this.#run = 0;
      this.#previous = -1;
      return value;
    }
    this.value = value;
    this.#run = this.#previous === value ? this.#run + 1 : 1;
    this.#previous = value;
    return 1;
  }
}

/** The parser or Worker owns the budget and the scheduling policy for this stage. */
export interface BzipVerifyWorkType {
  step(count: number): void;
  decoded(count: number): void;
  due(): boolean;
  pause(): Promise<void>;
}

let crcTable: Uint32Array | undefined;

/** Build the non-reflected BZip2 CRC table lazily in the agent that verifies blocks. */
function openCrc(): Uint32Array {
  const table = new Uint32Array(256);
  for (let i = 0; i < table.length; i++) {
    let value = i << 24;
    for (let bit = 0; bit < 8; bit++) value = (value << 1) ^ (value < 0 ? 0x04c11db7 : 0);
    table[i] = value >>> 0;
  }
  return table;
}

/** Checksum the untransformed block bytes with the same CRC used by the verifier. */
export function bzipChecksum(bytes: Uint8Array): number {
  const crc = crcTable ??= openCrc();
  let checksum = 0xffffffff;
  for (const byte of bytes) checksum = ((checksum << 8) ^ crc[((checksum >>> 24) ^ byte) & 255]!) >>> 0;
  return (checksum ^ 0xffffffff) >>> 0;
}

/** Turn frequencies into inverse BWT links in place, then walk the links to measure and checksum plaintext. */
export async function verifyBzipBlock(
  table: Uint32Array,
  position: number,
  origin: number,
  frequencies: Uint32Array,
  work: BzipVerifyWorkType,
): Promise<{ checksum: number; expanded: number }> {
  let total = 0;
  for (let i = 0; i < 256; i++) {
    const count = frequencies[i]!;
    frequencies[i] = total;
    total += count;
  }
  for (let i = 0; i < position; i++) {
    work.step(1);
    const byte = table[i]! & 255;
    const slot = frequencies[byte]!;
    frequencies[byte] = slot + 1;
    table[slot] = table[slot]! | (i << 8);
    if ((i & 4095) === 0 && work.due()) await work.pause();
  }
  const walker = new Walker(table, position, origin, work.step);
  const crc = crcTable ??= openCrc();
  let checksum = 0xffffffff;
  let count: number;
  let expanded = 0;
  while ((count = walker.next()) !== -1) {
    work.step(count);
    work.decoded(count);
    expanded += count;
    for (let i = 0; i < count; i++) checksum = ((checksum << 8) ^ crc[((checksum >>> 24) ^ walker.value) & 255]!) >>> 0;
    if (work.due()) await work.pause();
  }
  return { checksum: (checksum ^ 0xffffffff) >>> 0, expanded };
}
