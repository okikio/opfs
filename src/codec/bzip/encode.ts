/** Portable BZip2 block preparation. The member writer owns bit continuity and output admission. @module */
import { bzipChecksum } from "./block.ts";

/** Four equal input bytes can occupy five bytes after the first run-length transform. */
export function bzipTransformCapacity(length: number): number {
  return length + Math.floor(length / 4);
}

/** Upper work grant for one block, including the worst first transform, sort passes and MTF ranks. */
export function bzipPrepareSteps(length: number): number {
  const size = bzipTransformCapacity(length);
  // Preparation charges twice the input, a byte sort, at most ceil(log2(size))
  // refinement passes of 4 * size, and one rank search of at most 256 per symbol.
  return 2 * length + 256 + size * (3 + 4 * Math.ceil(Math.log2(Math.max(1, size))) + 256);
}

/** BZh1 allows 100,000 transformed bytes. A 64 KiB source block fits even after RLE expansion. */
export const bzipInputBlockBytes = 65536;

interface WorkType {
  step(count: number): void;
  checkpoint(): void | Promise<void>;
}

/** One complete block's canonical symbols. The preparation storage stays owned by the encoder. */
export interface BzipEncodedBlockType {
  /** Index of the original rotation in the sorted block. */
  readonly origin: number;
  /** CRC of the original uncompressed block. */
  readonly checksum: number;
  /** Byte values used by the transformed and run-coded block. */
  readonly alphabet: Uint8Array;
  /** Move-to-front and run symbols consumed by the Huffman writer. */
  readonly symbols: Uint16Array;
}

/** Sort the cyclic rotations using stable counting passes over successively doubled prefixes. */
export class BzipBlocks {
  readonly #run: Uint8Array;
  readonly #order: Uint32Array;
  readonly #next: Uint32Array;
  readonly #ranks: Uint32Array;
  readonly #renumber: Uint32Array;
  readonly #counts: Uint32Array;
  readonly #symbols: Uint16Array;
  readonly #present = new Uint8Array(256);
  readonly #alphabet = new Uint8Array(256);
  readonly #mtf = new Uint8Array(256);

  constructor(capacity: number) {
    this.#run = new Uint8Array(capacity);
    this.#order = new Uint32Array(capacity);
    this.#next = new Uint32Array(capacity);
    this.#ranks = new Uint32Array(capacity);
    this.#renumber = new Uint32Array(capacity);
    this.#counts = new Uint32Array(Math.max(256, capacity));
    this.#symbols = new Uint16Array(capacity + 1);
  }

  /** The reusable typed buffers allocated for a nonempty member. */
  static memory(capacity: number): number {
    return capacity * 19 + Math.max(256, capacity) * 4 + 2 + 768;
  }

  /** The returned ranges remain valid until this object prepares its next block. */
  async prepare(plain: Uint8Array, work: WorkType): Promise<BzipEncodedBlockType> {
    work.step(plain.length * 2);
    const checksum = bzipChecksum(plain);
    let length = 0;
    this.#present.fill(0);
    for (let at = 0; at < plain.length;) {
      const value = plain[at]!;
      let end = at + 1;
      const limit = Math.min(at + 259, plain.length);
      while (end < limit && plain[end] === value) end++;
      const run = end - at;
      this.#present[value] = 1;
      if (run >= 4) {
        this.#run.fill(value, length, length + 4);
        this.#run[length + 4] = run - 4;
        this.#present[run - 4] = 1;
        length += 5;
      } else {
        this.#run.fill(value, length, length + run);
        length += run;
      }
      at = end;
    }
    const order = await this.#sort(length, work);
    return this.#encode(order, length, checksum, work);
  }

  async #sort(length: number, work: WorkType): Promise<Uint32Array> {
    const bytes = this.#run;
    const counts = this.#counts;
    let order = this.#order;
    let next = this.#next;
    let ranks = this.#ranks;
    let renumber = this.#renumber;
    work.step(3 * length + 256);
    counts.fill(0, 0, 256);
    for (let i = 0; i < length; i++) counts[bytes[i]!]!++;
    starts(counts, 256);
    for (let i = 0; i < length; i++) order[counts[bytes[i]!]!++] = i;
    let classes = 0;
    let last = -1;
    for (let i = 0; i < length; i++) {
      const index = order[i]!;
      const byte = bytes[index]!;
      if (byte !== last) {
        classes++;
        last = byte;
      }
      ranks[index] = classes - 1;
    }
    for (let width = 1; width < length && classes < length; width *= 2) {
      await work.checkpoint();
      work.step(3 * length + classes);
      counts.fill(0, 0, classes);
      for (let i = 0; i < length; i++) counts[ranks[i]!]!++;
      starts(counts, classes);
      // Subtracting the prefix width preserves the order of the second halves.
      // A stable bucket pass by the first half then sorts the doubled prefixes.
      for (let i = 0; i < length; i++) {
        const start = order[i]! - width;
        const index = start < 0 ? start + length : start;
        next[counts[ranks[index]!]!++] = index;
      }
      let groups = 1;
      renumber[next[0]!] = 0;
      for (let i = 1; i < length; i++) {
        const current = next[i]!;
        const previous = next[i - 1]!;
        if (
          ranks[current] !== ranks[previous] ||
          ranks[(current + width) % length] !== ranks[(previous + width) % length]
        ) groups++;
        renumber[current] = groups - 1;
      }
      const oldOrder = order;
      order = next;
      next = oldOrder;
      const oldRanks = ranks;
      ranks = renumber;
      renumber = oldRanks;
      classes = groups;
    }
    return order;
  }

  #encode(order: Uint32Array, length: number, checksum: number, work: WorkType): BzipEncodedBlockType {
    const alphabet = this.#alphabet;
    const mtf = this.#mtf;
    const symbols = this.#symbols;
    let alphabetSize = 0;
    for (let value = 0; value < 256; value++) if (this.#present[value]) alphabet[alphabetSize++] = value;
    mtf.set(alphabet.subarray(0, alphabetSize));

    let zeros = 0;
    let written = 0;
    // A pending run is written least-significant digit first with digits one and two.
    const flush = () => {
      while (zeros) {
        zeros--;
        symbols[written++] = zeros & 1;
        zeros >>>= 1;
      }
    };
    let origin = 0;
    for (let i = 0; i < length; i++) {
      const start = order[i]!;
      if (start === 0) origin = i;
      const value = this.#run[start === 0 ? length - 1 : start - 1]!;
      let rank = 0;
      while (mtf[rank] !== value) rank++;
      work.step(rank + 1);
      if (!rank) {
        zeros++;
        continue;
      }
      flush();
      mtf.copyWithin(1, 0, rank);
      mtf[0] = value;
      symbols[written++] = rank + 1;
    }
    flush();
    symbols[written++] = alphabetSize + 1;
    return { origin, checksum, alphabet: alphabet.subarray(0, alphabetSize), symbols: symbols.subarray(0, written) };
  }
}

/** Convert the bucket counts into stable starting offsets in place. */
function starts(counts: Uint32Array, length: number): void {
  let total = 0;
  for (let i = 0; i < length; i++) {
    const count = counts[i]!;
    counts[i] = total;
    total += count;
  }
}
