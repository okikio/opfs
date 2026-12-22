/** Bounded RFC 1951 decoder shared by explicit container profiles. @module */
import { invalid } from "../format/error.ts";
import { distanceBases, distanceBits, lengthBases, lengthBits } from "./codes.ts";

/** An incomplete field can be resumed when its caller admits another input span. */
const needsInput = Symbol("Incomplete DEFLATE input");

/** Bit positions refer to the original packed block, so final-byte consumption is exact. */
export class DeflateBits {
  /** Current position measured in bits from the start of the borrowed source. */
  position = 0;
  /** Source view borrowed by the cursor for the duration of the decode. */
  bytes: Uint8Array;
  /** Start a bit cursor at the first byte of a stable input view. */
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  /** Consume the requested little-endian bits or refuse a truncated source. */
  read(count: number): number {
    if (count > this.bytes.length * 8 - this.position) throw needsInput;
    let value = 0;
    for (let bit = 0; bit < count; bit++, this.position++) {
      value |= ((this.bytes[this.position >>> 3]! >>> (this.position & 7)) & 1) << bit;
    }
    return value;
  }
  /** Keep the byte containing unread bits when a producer boundary splits a field. */
  supply(next: Uint8Array): void {
    const offset = Math.floor(this.position / 8);
    const rest = this.bytes.subarray(offset);
    this.position %= 8;
    if (rest.length === 0) {
      this.bytes = next;
    } else {
      this.bytes = new Uint8Array(rest.length + next.length);
      this.bytes.set(rest);
      this.bytes.set(next, rest.length);
    }
  }
  /** Skip unused bits to reach the next byte boundary before a stored block. */
  align(): void {
    this.position = Math.ceil(this.position / 8) * 8;
  }
}

/** A canonical Huffman decoding table. */
interface TreeType {
  readonly codes: ReadonlyMap<number, number>;
  readonly width: number;
}

/** Canonical trees use <= 288 symbols; incomplete trees are legal only for one length/distance symbol. */
function tree(lengths: readonly number[], alphabet: "codes" | "literal" | "distance"): TreeType {
  const counts = new Uint16Array(16);
  let width = 0;
  for (const length of lengths) {
    if (length < 0 || length > 15) throw invalid("DEFLATE Huffman length is invalid.");
    if (length) {
      counts[length] = counts[length]! + 1;
      width = Math.max(width, length);
    }
  }
  if (width === 0) {
    if (alphabet !== "distance") throw invalid("DEFLATE Huffman tree is empty.");
    return { codes: new Map(), width: 0 };
  }
  let left = 1;
  for (let length = 1; length <= 15; length++) {
    left = left * 2 - counts[length]!;
    if (left < 0) throw invalid("DEFLATE Huffman tree is oversubscribed.");
  }
  if (left !== 0 && (alphabet === "codes" || width !== 1)) throw invalid("DEFLATE Huffman tree is incomplete.");
  const next = new Uint16Array(16);
  let code = 0;
  for (let length = 1; length <= 15; length++) {
    code = (code + counts[length - 1]!) * 2;
    next[length] = code;
  }
  const codes = new Map<number, number>();
  for (let symbol = 0; symbol < lengths.length; symbol++) {
    const length = lengths[symbol]!;
    if (length) {
      codes.set(2 ** length + next[length]!, symbol);
      next[length] = next[length]! + 1;
    }
  }
  return { codes, width };
}

/** Huffman bits arrive most-significant-code-bit first despite integer fields being little-endian bits. */
function symbol(bits: DeflateBits, tree: TreeType): number {
  let code = 0;
  for (let length = 1; length <= tree.width; length++) {
    code = code * 2 + bits.read(1);
    const value = tree.codes.get(2 ** length + code);
    if (value !== undefined) return value;
  }
  throw invalid("DEFLATE Huffman code is absent from its tree.");
}

/** Repeat codes span both alphabets, but cannot invent a previous length or exceed their combined extent. */
function dynamic(bits: DeflateBits): readonly [TreeType, TreeType] {
  const literalCount = bits.read(5) + 257;
  const distanceCount = bits.read(5) + 1;
  const codeCount = bits.read(4) + 4;
  if (literalCount > 286) throw invalid("DEFLATE dynamic literal alphabet exceeds RFC 1951.");
  const order = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  const codes = Array<number>(19).fill(0);
  for (let i = 0; i < codeCount; i++) codes[order[i]!] = bits.read(3);
  const codeTree = tree(codes, "codes");
  const lengths: number[] = [];
  const count = literalCount + distanceCount;
  while (lengths.length < count) {
    const value = symbol(bits, codeTree);
    if (value < 16) {
      lengths.push(value);
      continue;
    }
    if (value === 16 && lengths.length === 0) throw invalid("DEFLATE repeat has no preceding code length.");
    const repeat = bits.read(value === 16 ? 2 : value === 17 ? 3 : 7) + (value === 18 ? 11 : 3);
    if (repeat > count - lengths.length) throw invalid("DEFLATE code-length repeat exceeds its alphabets.");
    const repeated = value === 16 ? lengths[lengths.length - 1]! : 0;
    for (let i = 0; i < repeat; i++) lengths.push(repeated);
  }
  if (lengths[256] === 0) throw invalid("DEFLATE literal tree has no end-of-block code.");
  return [tree(lengths.slice(0, literalCount), "literal"), tree(lengths.slice(literalCount), "distance")];
}

/**
 * Decode exactly one raw stream into an owned, exact-size result.
 *
 * Container wrappers admit compressed extents and checksums separately. This core permits zero to 65536 output bytes
 * and at most 32768 borrowed history bytes. Each independent gzip member must pass empty history. The caller reserves
 * source/output work before entry; admitBlock reserves cumulative CPU work before every block, including empty blocks
 * and dynamic table construction. Unused bits in the last byte are ignored, but extra bytes are refused.
 *
 * Cancellation is observed at block boundaries and before return. Synchronous decoding does not yield to the host,
 * so this is not preemptive cancellation. No partial output escapes a parse, budget or cancellation failure.
 */
export function readDeflate(
  packed: Uint8Array,
  size: number,
  history: Uint8Array,
  signal?: AbortSignal,
  admitBlock?: () => void,
): Uint8Array {
  signal?.throwIfAborted();
  if (packed.length < 1 || packed.length > 65536) {
    throw invalid("Raw DEFLATE packed extent exceeds its bounded profile.");
  }
  if (!Number.isSafeInteger(size) || size < 0 || size > 65536 || history.length > 32768) {
    throw invalid("Raw DEFLATE output/history exceeds its bounded profile.");
  }
  const bits = new DeflateBits(packed);
  const output = new Uint8Array(size);
  const decoder = new Inflate(bits, { signal, admitBlock, history });
  const at = decoder.fill(output);
  if (!decoder.done || at !== size || bits.position / 8 !== packed.length) {
    throw invalid("DEFLATE decoded size or final packed extent does not match the declared stream.");
  }
  signal?.throwIfAborted();
  return output;
}

/**
 * One raw stream with at most 32 KiB of private history. Each fill can resume after either a destination boundary
 * or a source boundary. Header/tree and Huffman-token reads commit atomically, while a match can continue
 * into the next destination without rereading its code. The destination can therefore be transferred.
 */
export class Inflate {
  readonly #window: Uint8Array | undefined;
  readonly #dictionary: Uint8Array | undefined;
  readonly #limit: number;
  #at = 0;
  #available: number;
  #phase: "block" | "stored" | "symbols" | "done" = "block";
  #final = false;
  #fixed?: readonly [TreeType, TreeType];
  #trees?: readonly [TreeType, TreeType];
  #left = 0;
  #distance = 0;
  #admitted = false;
  readonly #bits: DeflateBits;
  readonly #signal: AbortSignal | undefined;
  readonly #admitBlock: (() => void) | undefined;

  /** Borrowed history selects one exact destination. Streaming can seed its exclusive history ring with a preset. */
  constructor(
    bits: DeflateBits,
    options: {
      signal?: AbortSignal | undefined;
      admitBlock?: (() => void) | undefined;
      history?: Uint8Array;
      ring?: Uint8Array;
      preset?: Uint8Array | undefined;
      window?: number;
    },
  ) {
    this.#bits = bits;
    this.#signal = options.signal;
    this.#admitBlock = options.admitBlock;
    this.#dictionary = options.history;
    this.#limit = options.window ?? 32768;
    if (
      (options.ring && options.ring.length !== this.#limit) ||
      (options.history !== undefined && (options.ring !== undefined || options.preset !== undefined))
    ) throw new TypeError("Invalid DEFLATE history configuration.");
    // An empty cursor makes bytes left by an earlier member inaccessible.
    this.#window = options.history === undefined ? options.ring ?? new Uint8Array(this.#limit) : undefined;
    this.#available = options.history?.length ?? 0;
    if (this.#window && options.preset) {
      const suffix = options.preset.subarray(Math.max(0, options.preset.length - this.#limit));
      this.#window.set(suffix);
      this.#available = suffix.length;
      this.#at = suffix.length & (this.#limit - 1);
    }
  }

  /** Store only the bytes a following output view cannot borrow. */
  #retain(byte: number): void {
    if (this.#window) {
      this.#window[this.#at] = byte;
      this.#at = (this.#at + 1) & (this.#limit - 1);
    }
    if (this.#available < this.#limit) this.#available++;
  }

  /** Whether the cursor has completed the final DEFLATE block. */
  get done(): boolean {
    return this.#phase === "done";
  }

  /**
   * Write into a caller-owned destination. A short fill either ends the stream or needs more input.
   * The offset belongs to the caller so a producer boundary does not force another output allocation.
   */
  fill(output: Uint8Array, at = 0): number {
    const bits = this.#bits;
    this.#signal?.throwIfAborted();
    while (!this.done) {
      const start = bits.position;
      try {
        if (this.#left > 0) {
          if (at === output.length) break;
          const count = Math.min(this.#left, output.length - at);
          const end = at + count;
          if (this.#distance === 0) {
            // Stored blocks are byte-aligned. Copy only bytes present in the admitted span.
            const startByte = bits.position / 8;
            const length = Math.min(count, bits.bytes.length - startByte);
            if (length === 0) break;
            const bytes = bits.bytes.subarray(startByte, startByte + length);
            output.set(bytes, at);
            if (this.#window) {
              for (const byte of bytes) this.#retain(byte);
            } else this.#available = Math.min(this.#limit, this.#available + length);
            bits.position += length * 8;
            at += length;
            this.#left -= length;
            continue;
          }
          const distance = this.#distance;
          if (this.#window) {
            while (at < end) {
              const byte = this.#window[(this.#at - distance) & (this.#limit - 1)]!;
              output[at++] = byte;
              this.#retain(byte);
            }
          } else {
            const dictionary = this.#dictionary!;
            while (at - distance < 0 && at < end) {
              output[at] = dictionary[dictionary.length + at - distance]!;
              at++;
            }
            while (at < end) {
              output[at] = output[at - distance]!;
              at++;
            }
            this.#available = Math.min(this.#limit, this.#available + count);
          }
          this.#left -= count;
          continue;
        }
        if (this.#phase === "block") {
          this.#signal?.throwIfAborted();
          if (!this.#admitted) this.#admitBlock?.();
          this.#admitted = true;
          const final = bits.read(1) !== 0;
          const kind = bits.read(2);
          if (kind === 3) throw invalid("Reserved DEFLATE block type.");
          if (kind === 0) {
            bits.align();
            const count = bits.read(16);
            if ((count ^ bits.read(16)) !== 65535) throw invalid("DEFLATE stored-block length complement failed.");
            this.#left = count;
            this.#distance = 0;
            this.#phase = "stored";
          } else {
            this.#trees = kind === 1
              ? this.#fixed ??= [
                tree(Array.from({ length: 288 }, (_, i) => i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8), "literal"),
                tree(Array<number>(32).fill(5), "distance"),
              ]
              : dynamic(bits);
            this.#phase = "symbols";
          }
          this.#final = final;
          this.#admitted = false;
          continue;
        }
        if (this.#phase === "symbols") {
          const [literals, distanceTree] = this.#trees!;
          const value = symbol(bits, literals);
          if (value < 256) {
            if (at === output.length) {
              bits.position = start;
              break;
            }
            output[at++] = value;
            this.#retain(value);
            continue;
          }
          if (value !== 256) {
            if (value > 285) throw invalid("DEFLATE reserved length symbol.");
            const index = value - 257;
            const count = lengthBases[index]! + bits.read(lengthBits[index]!);
            const distanceCode = symbol(bits, distanceTree);
            if (distanceCode > 29) throw invalid("DEFLATE reserved distance symbol.");
            const distance = distanceBases[distanceCode]! + bits.read(distanceBits(distanceCode));
            if (distance > this.#limit) throw invalid("DEFLATE match exceeds the declared history window.");
            if (distance > this.#available) throw invalid("DEFLATE match precedes available history.");
            this.#left = count;
            this.#distance = distance;
            continue;
          }
        }
        this.#phase = this.#final ? "done" : "block";
        if (this.#final) bits.align();
      } catch (error) {
        if (error !== needsInput) throw error;
        bits.position = start;
        break;
      }
    }
    return at;
  }
}
