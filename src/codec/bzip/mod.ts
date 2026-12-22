/** Pure bounded BZip2 decoding with verified-block output and separate whole-stream evidence. @module */
import type { ByteSource } from "../../source.ts";
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { BzipDecoderType, BzipOptionsType, BzipResultType } from "./types.ts";
import { verifyBzipBlock, Walker } from "./block.ts";
import { type BzipVerificationType, type BzipWorkerSlotType, openBzipPool } from "./worker.ts";
import { resolveKernels } from "../../native/mod.ts";
import { bzipLimitBytes, bzipReceiptBytes, type BzipStreamSessionType } from "../../native/bzip.ts";
import { BZIP_STATUS_BASE, type BzipState } from "../../native/types.ts";

/**
 * The messages of the native kernel's block errors, indexed by the error number in `crates/core/src/bzip.rs`. Each
 * is the message of the TypeScript loop that fails at the same point, so both paths throw the same `FormatError`.
 */
const BZIP_ERRORS: readonly string[] = [
  "BZip2 RUNA/RUNB expansion exceeds transformed block.",
  "BZip2 MTF symbol exceeds transformed block.",
  "BZip2 Huffman selectors ended before EOB.",
  "BZip2 Huffman symbol is absent from its tree.",
  "BZip2 packed bit extent is incomplete.",
  "BZip2 RLE count byte is missing.",
  "BZip2 inverse BWT pointer exceeds its block.",
  "BZip2 verified replay ended early.",
];

/** The `FormatError` for a native kernel status below `BZIP_STATUS_BASE`. */
function kernelError(code: number): FormatError {
  const error = BZIP_STATUS_BASE - code;
  if (error === 8) return new FormatError("budget-exceeded", "BZip2 CPU step limit exceeded.");
  if (error === 9) return new FormatError("budget-exceeded", "Decoded byte limit exceeded.");
  const message = BZIP_ERRORS[error];
  if (message === undefined) throw new TypeError(`The BZip2 kernel returned an unknown status ${code}.`);
  return invalid(message);
}

/** The phases of the native kernel, as `crates/core/src/bzip.rs` numbers them. */
const SYMBOLS = 0;
const INVERT = 1;
const VERIFY = 2;
const EMIT = 3;
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Refills preserve at most seven undecoded bytes; returned foreign source views are copied before reuse. */
class Cursor {
  readonly bytes: Uint8Array;
  readonly #budget: FormatBudget;
  readonly #size: number;
  readonly #chunk: number;
  readonly #step: (count: number) => void;
  bit = 0;
  end = 0;
  fetched = 0;
  consumed = 0;
  constructor(budget: FormatBudget, size: number, chunk: number, step: (count: number) => void) {
    this.#budget = budget;
    this.#size = size;
    this.#chunk = chunk;
    this.#step = step;
    this.bytes = new Uint8Array(chunk + 8);
  }
  get available(): number {
    return this.end * 8 - this.bit;
  }
  async ensure(count: number): Promise<void> {
    if (this.available >= count) return;
    const discard = this.bit >>> 3;
    this.bytes.copyWithin(0, discard, this.end);
    this.end -= discard;
    this.bit -= discard * 8;
    while (this.available < count && this.fetched < this.#size) {
      const length = Math.min(this.#chunk, this.#size - this.fetched, this.bytes.length - this.end);
      const bytes = await this.#budget.read(this.fetched, length);
      this.bytes.set(bytes, this.end);
      this.end += length;
      this.fetched += length;
    }
    if (this.available < count) throw invalid("BZip2 packed bits are truncated.");
  }
  read(count: number): number {
    if (count > this.available) throw invalid("BZip2 packed bit extent is incomplete.");
    this.#step(count);
    let value = 0;
    for (let i = 0; i < count; i++, this.bit++, this.consumed++) {
      value = value * 2 + ((this.bytes[this.bit >>> 3]! >>> (7 - (this.bit & 7))) & 1);
    }
    return value;
  }
  async field(count: number): Promise<number> {
    if (this.available < count) await this.ensure(count);
    return this.read(count);
  }
}

/** A canonical Huffman decoding table. */
interface TreeType {
  readonly counts: Uint16Array;
  readonly first: Uint32Array;
  readonly starts: Uint16Array;
  readonly symbols: Uint16Array;
  readonly width: number;
}

/** Flat canonical tables bound allocation by the alphabet, not by 2^maximum-code-length. */
function tree(lengths: Uint8Array, step: (count: number) => void): TreeType {
  const counts = new Uint16Array(21);
  let width = 0;
  for (const length of lengths) {
    counts[length] = counts[length]! + 1;
    width = Math.max(width, length);
  }
  const first = new Uint32Array(21);
  const starts = new Uint16Array(21);
  let code = 0;
  let used = 0;
  let left = 1;
  for (let length = 1; length <= 20; length++) {
    left = left * 2 - counts[length]!;
    if (left < 0) throw invalid("BZip2 Huffman tree is oversubscribed.");
    code = (code + counts[length - 1]!) * 2;
    first[length] = code;
    starts[length] = used;
    used += counts[length]!;
  }
  const symbols = new Uint16Array(lengths.length);
  let at = 0;
  for (let length = 1; length <= width; length++) {
    for (let symbol = 0; symbol < lengths.length; symbol++) {
      step(1);
      if (lengths[symbol] === length) symbols[at++] = symbol;
    }
  }
  return { counts, first, starts, symbols, width };
}

/** Decodes one Huffman symbol with the table. */
function symbol(cursor: Cursor, table: TreeType): number {
  let code = 0;
  for (let length = 1; length <= table.width; length++) {
    code = code * 2 + cursor.read(1);
    const delta = code - table.first[length]!;
    if (delta >= 0 && delta < table.counts[length]!) return table.symbols[table.starts[length]! + delta]!;
  }
  throw invalid("BZip2 Huffman symbol is absent from its tree.");
}

/** Decode one non-randomized BZh1..9 stream. Concatenation, whole trailing bytes and nonzero padding are refused.
 * The source stays borrowed. A whole transformed block is materialized, then traversed twice: once for CRC and
 * once to emit verified output. Cancellation joins through finished, never by closing the borrowed source.
 */
export function createBzipDecoder(source: ByteSource, options: BzipOptionsType = {}): BzipDecoderType {
  options = { ...options };
  const { size, identity, stability } = source;
  assertInteger(size, "BZip2 source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown BZip2 stability evidence.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("BZip2 identity exceeds 8192 UTF16 code units.");
  }
  if (!stability && !options.allowUnverifiedSource) {
    throw unsupported("BZip2 requires source stability or explicit unverified-source acceptance.");
  }
  const snapshot: ByteSource = {
    size,
    read: source.read.bind(source),
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  };
  const inputChunk = options.inputChunkBytes ?? 65536;
  const outputChunk = options.outputChunkBytes ?? 65536;
  const maximumBlock = options.maxBlockBytes ?? 900000;
  const maximumMemory = options.maxMemoryBytes ?? 8 * 1024 * 1024;
  const maximumBlocks = options.maxBlocks ?? 4096;
  const maximumSteps = options.maxSteps ?? 256 * 1024 * 1024;
  const nativeStream = options.streamBackend === "native";
  const nativeSpan = Math.min(inputChunk, 4096);
  const verification = options.verificationWorker;
  if (verification && (options.native || nativeStream || options.ledger || options.yield)) {
    throw new TypeError("BZip2 block Workers require portable framing, local work limits and Worker scheduling.");
  }
  const pool = verification ? openBzipPool(verification) : undefined;
  for (
    const [name, value] of Object.entries({
      inputChunk,
      outputChunk,
      maximumBlock,
      maximumMemory,
      maximumBlocks,
      maximumSteps,
    })
  ) assertInteger(value, name);
  if (
    !inputChunk || inputChunk > 65536 || !outputChunk || outputChunk > 65536 || maximumBlock > 900000 ||
    maximumMemory > 16 * 1024 * 1024 || maximumBlocks > 65536 || maximumSteps > 1024 * 1024 * 1024
  ) throw new RangeError("BZip2 implementation policy ceiling exceeded.");
  const fixedMemory = nativeStream
    ? inputChunk + nativeSpan + outputChunk + bzipLimitBytes + bzipReceiptBytes
    : inputChunk + 8 + outputChunk + 65536;
  if (fixedMemory > maximumMemory) {
    throw new FormatError("budget-exceeded", "BZip2 cursor/table/output scratch exceeds memory policy.");
  }
  const local = createFormatLedger(options);
  const budget = new FormatBudget(snapshot, {
    ...options,
    ledger: {
      reserve(kind, count) {
        local.reserve(kind, count);
        options.ledger?.reserve(kind, count);
      },
      inspect: () => local.inspect(),
    },
  });
  const abort = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal;
  // Input reads observe the same internal cancellation authority as the pure kernel.
  const inputBudget = new FormatBudget(snapshot, {
    ...options,
    ledger: {
      reserve(kind, count) {
        local.reserve(kind, count);
        options.ledger?.reserve(kind, count);
      },
      inspect: () => local.inspect(),
    },
  }, signal);
  let steps = 0;
  let nextYield = 4096;
  let stopped = false;
  let settled = false;
  let cancelled = false;
  const cancelReason = new Error("BZip2 decoder was cancelled.");
  let active: Promise<void> | undefined;
  let blocks = 0;
  let verifiedBlocks = 0;
  let blockBytes: number | undefined;
  let memoryBytes = fixedMemory;
  const emptyTable = new Uint32Array(0);
  let table: Uint32Array = emptyTable;
  let replaySlot: BzipWorkerSlotType | undefined;
  let allocated = 0;
  let footer = false;
  let deferred: { reason: unknown } | undefined;
  const verifying: {
    slot: BzipWorkerSlotType;
    ready: Promise<BzipVerificationType & { table: Uint32Array }>;
    expected: number;
    position: number;
    origin: number;
    steps: number;
    decoded: number;
  }[] = [];
  let walker: Walker | undefined;
  let remaining = 0;
  let pending = 0;
  let combined = 0;
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let resolve!: (result: BzipResultType) => void;
  let reject!: (reason: unknown) => void;
  const finished = new Promise<BzipResultType>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  void finished.catch(() => {});
  const check = (): void => {
    signal.throwIfAborted();
    if (stopped) throw cancelReason;
  };
  const step = (count: number): void => {
    check();
    if (count > maximumSteps - steps) throw new FormatError("budget-exceeded", "BZip2 CPU step limit exceeded.");
    steps += count;
  };
  const pause = async (): Promise<void> => {
    if (steps >= nextYield) {
      nextYield = steps + 4096;
      if (options.yield) await options.yield();
      check();
    }
  };
  const cursor = new Cursor(inputBudget, size, nativeStream ? 0 : inputChunk, step);
  // The native kernel, when one is supplied, runs the four hot loops of each block. It charges the same steps and
  // decoded bytes at the same points and stops where these loops await, so the counters, the yields and the first
  // error do not depend on the backend. The state is opened with the first block, where the TypeScript table is.
  const kernel = nativeStream ? undefined : resolveKernels(options.native).bzip;
  let state: BzipState | undefined;
  let session: BzipStreamSessionType | undefined;
  const numbers = new Float64Array(9);
  const none = new Uint8Array(0);
  /** Runs native phase `op` to its end, doing the refills, yields and charges that it stops for. */
  const drive = async (op: number, out?: Uint8Array): Promise<void> => {
    while (true) {
      check();
      const from = cursor.bit >>> 3;
      // With a yield callback, a phase returns every 4096 steps, so a short window keeps the Wasm copy small.
      const to = options.yield ? Math.min(cursor.end, from + 1024) : cursor.end;
      const window = op === SYMBOLS ? cursor.bytes.subarray(from, to) : none;
      numbers[0] = steps;
      numbers[1] = nextYield;
      numbers[2] = maximumSteps;
      numbers[3] = budget.limits.maxDecodedBytes - budget.inspect().decodedBytes;
      numbers[4] = options.yield ? 1 : 0;
      numbers[5] = 0;
      numbers[6] = 0;
      const code = state!.run(op, window, cursor.bit & 7, numbers, out);
      steps = numbers[0]!;
      nextYield = numbers[1]!;
      cursor.bit += numbers[6]!;
      cursor.consumed += numbers[6]!;
      // A decoded-byte failure includes the amount that did not fit, so this charge throws the budget's own error.
      if (numbers[5]) budget.decoded(numbers[5]);
      if (code === 0) return;
      if (code === 1) {
        if (cursor.available < 20) await cursor.ensure(20);
      } else if (code === 2) await pause();
      else throw kernelError(code);
    }
  };
  const verificationWork = {
    step,
    decoded: (count: number) => budget.decoded(count),
    due: () => steps >= nextYield,
    pause,
  };
  const result = (status: "complete" | "cancelled"): BzipResultType => ({
    status,
    integrity: status === "complete" ? "checksum-verified" : "checksum-pending",
    ...(blockBytes === undefined ? {} : { blockBytes }),
    blocks,
    verifiedBlocks,
    steps,
    memoryBytes,
    work: local.inspect(),
  });
  let retirement: Promise<void> | undefined;
  const retireSession = (reason?: unknown): Promise<void> | void => {
    if (retirement) return retirement;
    const owned = session;
    session = undefined;
    if (owned?.close) {
      retirement = owned.close(reason);
      // Abort may start retirement while a borrowed callback or Worker reply is still pending.
      void retirement.catch(() => {});
      return retirement;
    }
    owned?.[Symbol.dispose]();
  };
  const retire = (reason?: unknown): Promise<void> | void => {
    options.signal?.removeEventListener("abort", onAbort);
    table = emptyTable;
    verifying.length = 0;
    replaySlot = undefined;
    walker = undefined;
    state?.[Symbol.dispose]?.();
    state = undefined;
    return pool ? pool.close() : retireSession(reason);
  };
  const complete = async (status: "complete" | "cancelled"): Promise<void> => {
    if (settled) return;
    settled = true;
    stopped = true;
    try {
      await retire();
      resolve(result(status));
    } catch (reason) {
      reject(reason);
    }
  };
  const fail = async (reason: unknown): Promise<void> => {
    if (settled) return;
    settled = true;
    stopped = true;
    abort.abort(reason);
    controller.error(reason);
    try {
      await retire(reason);
      reject(reason);
    } catch (cleanup) {
      reject(new AggregateError([reason, cleanup], "BZip2 decoding and session retirement failed."));
    }
  };
  const onAbort = (): void => {
    if (!settled) {
      stopped = true;
      if (!active) void fail(options.signal?.reason);
      else if (session?.close) retireSession(options.signal?.reason);
    }
  };

  const open = async (): Promise<void> => {
    if (await cursor.field(24) !== 0x425a68) throw invalid("BZip2 header must be BZh.");
    const level = await cursor.field(8);
    if (level < 49 || level > 57) throw invalid("BZip2 block level must be 1..9.");
    blockBytes = (level - 48) * 100000;
    if (blockBytes > maximumBlock) {
      throw new FormatError("budget-exceeded", "BZip2 advertised transformed block exceeds policy.");
    }
  };

  const finishMember = async (): Promise<void> => {
    const expected = await cursor.field(32);
    if (expected !== combined) throw new FormatError("checksum-mismatch", "BZip2 combined stream CRC mismatch.");
    const pad = (8 - cursor.consumed % 8) % 8;
    if (pad && await cursor.field(pad) !== 0) {
      throw unsupported("BZip2 selected profile requires zero final padding bits.");
    }
    if (cursor.consumed / 8 !== size) throw unsupported("BZip2 concatenation and trailing bytes are not supported.");
    check();
  };

  /** Parse a whole transformed block without buffering its potentially much larger expanded plaintext. */
  const block = async (slot?: BzipWorkerSlotType): Promise<boolean> => {
    const first = await cursor.field(24);
    const last = await cursor.field(24);
    if (first === 0x177245 && last === 0x385090) {
      if (slot) footer = true;
      else await finishMember();
      return false;
    }
    if (first !== 0x314159 || last !== 0x265359) throw invalid("BZip2 block marker is invalid.");
    if (blocks === maximumBlocks) throw new FormatError("budget-exceeded", "BZip2 block count limit exceeded.");
    blocks++;
    const expectedCRC = await cursor.field(32);
    if (await cursor.field(1)) throw unsupported("Randomized legacy BZip2 blocks are not supported.");
    const origin = await cursor.field(24);
    if (origin >= blockBytes!) throw invalid("BZip2 origin exceeds transformed block capacity.");
    if (slot?.table) {
      table = slot.table;
      delete slot.table;
    } else if (!table.length && !state) {
      const extent = blockBytes! * 4 + (pool?.controlBytes ?? 0);
      const required = fixedMemory + (allocated + 1) * extent;
      if (required > maximumMemory) {
        throw new FormatError("budget-exceeded", "BZip2 transformed block exceeds memory policy.");
      }
      memoryBytes = required;
      allocated++;
      if (kernel) state = kernel.open(blockBytes!);
      else table = slot?.verifier.allocate(blockBytes!) ?? new Uint32Array(blockBytes!);
    }
    const groups = await cursor.field(16);
    const alphabet = new Uint8Array(256);
    let alphabetSize = 0;
    for (let group = 0; group < 16; group++) {
      if ((groups >>> (15 - group)) & 1) {
        const flags = await cursor.field(16);
        for (let bit = 0; bit < 16; bit++) if ((flags >>> (15 - bit)) & 1) alphabet[alphabetSize++] = group * 16 + bit;
      }
    }
    if (!alphabetSize) throw invalid("BZip2 used alphabet is empty.");
    const treeCount = await cursor.field(3);
    const selectorCount = await cursor.field(15);
    if (treeCount < 2 || treeCount > 6 || !selectorCount) throw invalid("BZip2 Huffman selector counts are invalid.");
    const selectors = new Uint8Array(selectorCount);
    const selectorMtf = Uint8Array.from({ length: treeCount }, (_, i) => i);
    for (let i = 0; i < selectorCount; i++) {
      let index = 0;
      while (await cursor.field(1)) {
        if (++index >= treeCount) throw invalid("BZip2 selector MTF index exceeds its alphabet.");
      }
      const value = selectorMtf[index]!;
      step(index + 1);
      for (; index > 0; index--) selectorMtf[index] = selectorMtf[index - 1]!;
      selectorMtf[0] = value;
      selectors[i] = value;
      if (steps >= nextYield) await pause();
    }
    const trees: TreeType[] = [];
    const symbolCount = alphabetSize + 2;
    const codeLengths = new Uint8Array(treeCount * symbolCount);
    for (let i = 0; i < treeCount; i++) {
      let current = await cursor.field(5);
      const lengths = codeLengths.subarray(i * symbolCount, (i + 1) * symbolCount);
      for (let j = 0; j < symbolCount; j++) {
        while (true) {
          if (current < 1 || current > 20) throw invalid("BZip2 Huffman code length exceeds 1..20.");
          if (!await cursor.field(1)) break;
          current += await cursor.field(1) ? -1 : 1;
          if (steps >= nextYield) await pause();
        }
        lengths[j] = current;
      }
      trees.push(tree(lengths, step));
      if (steps >= nextYield) await pause();
    }
    if (state) {
      return await native(alphabet.subarray(0, alphabetSize), selectors, codeLengths, treeCount, origin, expectedCRC);
    }
    let selector = -1;
    let selected = 0;
    let position = 0;
    const frequencies = new Uint32Array(256);
    const mtf = alphabet.slice(0, alphabetSize);
    // Each group selects one table for fifty symbols including run codes. Refill and scheduling
    // stay outside this synchronous buffered path, rather than allocating a promise per symbol.
    const next = (): number => {
      if (selected === 0) {
        if (++selector >= selectors.length) throw invalid("BZip2 Huffman selectors ended before EOB.");
        selected = 50;
      }
      selected--;
      return symbol(cursor, trees[selectors[selector]!]!);
    };
    if (cursor.available < 20) await cursor.ensure(20);
    let value = next();
    while (value !== alphabetSize + 1) {
      if (value < 2) {
        let run = 0;
        let weight = 1;
        do {
          const add = (value + 1) * weight;
          if (add > blockBytes! - position - run) throw invalid("BZip2 RUNA/RUNB expansion exceeds transformed block.");
          run += add;
          weight *= 2;
          if (cursor.available < 20) await cursor.ensure(20);
          value = next();
        } while (value < 2);
        budget.decoded(run);
        for (let offset = 0; offset < run; offset += 4096) {
          const count = Math.min(4096, run - offset);
          step(count);
          table.fill(mtf[0]!, position + offset, position + offset + count);
          if (steps >= nextYield) await pause();
        }
        frequencies[mtf[0]!] = frequencies[mtf[0]!]! + run;
        position += run;
        if (steps >= nextYield) await pause();
        continue;
      }
      const index = value - 1;
      if (index >= alphabetSize || position === blockBytes) {
        throw invalid("BZip2 MTF symbol exceeds transformed block.");
      }
      step(index + 1);
      budget.decoded(1);
      const byte = mtf[index]!;
      for (let i = index; i > 0; i--) mtf[i] = mtf[i - 1]!;
      mtf[0] = byte;
      table[position++] = byte;
      frequencies[byte] = frequencies[byte]! + 1;
      if (cursor.available < 20) await cursor.ensure(20);
      value = next();
      if (steps >= nextYield) await pause();
    }
    if (!position || origin >= position) throw invalid("BZip2 origin exceeds actual transformed block.");
    if (slot) {
      const reserved = reservations();
      const ready = slot.verifier.verify(
        table,
        position,
        origin,
        frequencies,
        maximumSteps - steps - reserved.steps,
        budget.limits.maxDecodedBytes - local.inspect().decodedBytes - reserved.decoded,
        signal,
      );
      // A later request can finish first. Keep its refusal observed until it reaches the head of the queue.
      void ready.catch(() => {});
      verifying.push({ slot, ready, expected: expectedCRC, position, origin, ...verificationGrant(position) });
      table = emptyTable;
    } else {
      const verified = await verifyBzipBlock(table, position, origin, frequencies, verificationWork);
      accept(verified, expectedCRC, position, origin);
    }
    return true;
  };

  function accept(
    verified: Pick<BzipVerificationType, "checksum" | "expanded">,
    expected: number,
    position: number,
    origin: number,
  ): void {
    if (verified.checksum !== expected) throw new FormatError("checksum-mismatch", "BZip2 block CRC mismatch.");
    verifiedBlocks++;
    combined = (((combined << 1) | (combined >>> 31)) ^ expected) >>> 0;
    walker = new Walker(table, position, origin, step);
    remaining = verified.expanded;
    pending = 0;
    check();
  }

  function verificationGrant(position: number) {
    // Five transformed bytes can produce at most 259 plaintext bytes. Reserve both walks and output.
    const expanded = 52 * position;
    return { steps: 3 * position + 2 * expanded, decoded: 2 * expanded };
  }

  function reservations() {
    return verifying.reduce(
      (work, next) => ({ steps: work.steps + next.steps, decoded: work.decoded + next.decoded }),
      { steps: 0, decoded: 0 },
    );
  }

  /** Start read-ahead only when even the worst remaining block leaves room for all earlier output. */
  function canReadAhead(): boolean {
    const capacity = blockBytes!;
    const reserved = reservations();
    const next = verificationGrant(capacity);
    // Parsing charges source bits, at most six MTF moves per selector, at most twenty construction
    // steps per Huffman symbol, and at most 256 moves or run fills per transformed byte.
    const bits = 8 * Math.min(size - Math.floor(cursor.consumed / 8), maximumSteps);
    const parseSteps = bits + 6 * 32767 + 20 * 6 * 258 + 256 * capacity;
    return reserved.steps + next.steps + parseSteps <= maximumSteps - steps &&
      reserved.decoded + next.decoded + capacity <= budget.limits.maxDecodedBytes - local.inspect().decodedBytes;
  }

  /** Admit and publish a verified block in wire order, including when later work failed first. */
  async function nextVerified(): Promise<boolean> {
    if (replaySlot) {
      walker = undefined;
      pool!.release(replaySlot, table);
      replaySlot = undefined;
      table = emptyTable;
    }
    const extent = 4 * blockBytes! + pool!.controlBytes;
    const capacity = Math.max(1, Math.min(pool!.capacity, Math.floor((maximumMemory - fixedMemory) / extent)));
    while (!footer && !deferred && verifying.length < capacity && (!verifying.length || canReadAhead())) {
      const slot = pool!.acquire();
      try {
        if (!await block(slot)) pool!.release(slot, slot.table);
      } catch (reason) {
        deferred = { reason };
      }
    }
    const first = verifying.shift();
    if (!first) {
      if (deferred) throw deferred.reason;
      await finishMember();
      return false;
    }
    const verified = await first.ready;
    step(verified.steps);
    budget.decoded(verified.expanded);
    table = verified.table;
    replaySlot = first.slot;
    accept(verified, first.expected, first.position, first.origin);
    return true;
  }

  /** The rest of `block()` on the native kernel, from the code lengths to the verified block. */
  const native = async (
    alphabet: Uint8Array,
    selectors: Uint8Array,
    lengths: Uint8Array,
    treeCount: number,
    origin: number,
    expectedCRC: number,
  ): Promise<boolean> => {
    state!.start(alphabet, selectors, lengths, treeCount, origin);
    await drive(SYMBOLS);
    const position = numbers[7]!;
    if (!position || origin >= position) throw invalid("BZip2 origin exceeds actual transformed block.");
    await drive(INVERT);
    await drive(VERIFY);
    if (numbers[7] !== expectedCRC) throw new FormatError("checksum-mismatch", "BZip2 block CRC mismatch.");
    verifiedBlocks++;
    combined = (((combined << 1) | (combined >>> 31)) ^ expectedCRC) >>> 0;
    remaining = numbers[8]!;
    pending = 0;
    check();
    return true;
  };

  const emit = async (): Promise<Uint8Array> => {
    const count = Math.min(outputChunk, remaining);
    budget.output(count);
    budget.decoded(count);
    step(count);
    const bytes = new Uint8Array(count);
    if (state) {
      await drive(EMIT, bytes);
      remaining -= count;
      check();
      return bytes;
    }
    let at = 0;
    while (at < count) {
      if (!pending) {
        pending = walker!.next();
        if (pending < 0) throw invalid("BZip2 verified replay ended early.");
        if (!pending) continue;
      }
      const size = Math.min(pending, count - at);
      bytes.fill(walker!.value, at, at + size);
      at += size;
      pending -= size;
      if ((at & 4095) === 0 && steps >= nextYield) await pause();
    }
    remaining -= count;
    check();
    return bytes;
  };

  let offered: Uint8Array = none;
  let consumed = 0;
  let fetched = 0;
  let needsInput = true;
  let decoded = 0;

  /** Keep I/O, the external ledger, and abort ownership on the host. Rust owns the member cursor. */
  const pullNative = async (): Promise<Uint8Array | undefined> => {
    if (!session) {
      const native = options.native;
      if (!native?.createBzipStreamSession) throw unsupported("This backend has no whole-member BZip2 decoder.");
      session = native.createBzipStreamSession({
        ...budget.limits,
        maxBlockBytes: maximumBlock,
        maxBlocks: maximumBlocks,
        maxMemoryBytes: maximumMemory - fixedMemory,
        maxSteps: maximumSteps,
        outputChunkBytes: outputChunk,
      });
    }
    while (true) {
      check();
      if (needsInput && consumed === offered.length && fetched < size) {
        const length = Math.min(inputChunk, size - fetched);
        offered = new Uint8Array(await inputBudget.read(fetched, length));
        fetched += length;
        consumed = 0;
        check();
      }
      const end = Math.min(offered.length, consumed + nativeSpan);
      const input = offered.subarray(consumed, end);
      const final = fetched === size && end === offered.length;
      const capacity = Math.min(remaining, outputChunk);
      if (capacity) {
        // The verified-block receipt gives the exact replay extent. Admit output before the session allocates it.
        budget.output(capacity);
        budget.decoded(capacity);
      }
      const next = await session.step(input, capacity, final);
      check();
      if (
        next.read > input.length || next.decodedBytes < decoded || next.steps < steps || next.steps > maximumSteps ||
        next.blocks < blocks || next.blocks > maximumBlocks || next.verifiedBlocks < verifiedBlocks ||
        next.verifiedBlocks > next.blocks || next.memoryBytes + fixedMemory > maximumMemory ||
        (next.blockBytes !== 0 && (next.blockBytes % 100000 !== 0 || next.blockBytes > maximumBlock)) ||
        (blockBytes !== undefined && next.blockBytes !== blockBytes) ||
        (capacity && (next.status !== "output" || next.read !== 0 || next.bytes.length !== capacity ||
          next.decodedBytes !== decoded + capacity)) ||
        (!capacity && (next.status === "output" || next.bytes.length))
      ) throw invalid("BZip2 native stream returned inconsistent progress.");
      // Internal work stops at a bounded checkpoint. Charge it before granting further work or publishing output.
      if (!capacity) budget.decoded(next.decodedBytes - decoded);
      consumed += next.read;
      decoded = next.decodedBytes;
      steps = next.steps;
      blocks = next.blocks;
      verifiedBlocks = next.verifiedBlocks;
      memoryBytes = fixedMemory + next.memoryBytes;
      blockBytes = next.blockBytes || undefined;
      needsInput = next.status === "input";
      switch (next.status) {
        case "done":
          return undefined;
        case "block":
          remaining = next.blockOutput;
          break;
        case "output":
          remaining -= capacity;
          return next.bytes;
        case "yield":
          await options.yield?.();
          break;
      }
    }
  };

  const stream = new ReadableStream<Uint8Array>({
    start(control) {
      controller = control;
      options.signal?.addEventListener("abort", onAbort, { once: true });
      if (options.signal?.aborted) onAbort();
    },
    async pull(control) {
      if (settled) return;
      // Publish the join before a borrowed read/yield callback can reenter cancellation.
      active = Promise.resolve().then(async () => {
        try {
          check();
          let bytes: Uint8Array | undefined;
          if (nativeStream) {
            bytes = await pullNative();
          } else {
            if (blockBytes === undefined) await open();
            while (!remaining) {
              if (!(pool ? await nextVerified() : await block())) break;
            }
            if (remaining) bytes = await emit();
          }
          check();
          if (!bytes) {
            control.close();
            await complete("complete");
            return;
          }
          control.enqueue(bytes);
          if (options.yield) {
            await options.yield();
            check();
          }
        } catch (reason) {
          if (!(cancelled && reason === cancelReason)) await fail(reason);
        }
      });
      await active;
      active = undefined;
      if (cancelled && !settled) await complete("cancelled");
    },
    cancel() {
      cancelled = true;
      stopped = true;
      abort.abort(cancelReason);
      if (!active) return complete("cancelled");
      if (session?.close) retireSession(cancelReason);
    },
  }, { highWaterMark: 0 });
  return Object.freeze({ stream, finished });
}

export type { BzipDecoderType, BzipOptionsType, BzipResultType } from "./types.ts";

export { serveBzipBlockWorker } from "./worker.ts";
export type { BzipWorkerOptionsType } from "./worker.ts";
