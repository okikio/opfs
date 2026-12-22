/** Limit and receipt encoding for the whole-member BZip2 bindings. @module */
import { isBytes, toView } from "../bytes.ts";
import { type BzipEncodedBlockType, bzipTransformCapacity } from "../codec/bzip/encode.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";
import { type FormatLimitsType, resolveLimits } from "../format/budget.ts";
import { assertInteger } from "../integer.ts";
import { BZIP_STATUS_BASE } from "./types.ts";

const extent = 65536;
export const bzipLimitBytes = 64;
export const bzipReceiptBytes = 72;

/** Limits for one Rust member and its output staging. */
export interface BzipStreamLimitsType {
  /** Maximum compressed input for a decoder or original input for a writer, in bytes. */
  readonly maxSourceBytes: number;
  /** Maximum number of bytes the decoder may expand before refusing the input. */
  readonly maxDecodedBytes: number;
  /** Maximum number of bytes the operation may produce, including format overhead for writers. */
  readonly maxOutputBytes: number;
  /** Maximum working size of one block, in bytes. */
  readonly maxBlockBytes: number;
  /** Maximum number of blocks admitted over the whole operation. */
  readonly maxBlocks: number;
  /** Maximum number of bytes admitted for native working storage. */
  readonly maxMemoryBytes: number;
  /** Maximum amount of algorithm work admitted in native work units. */
  readonly maxSteps: number;
  /** Maximum bytes returned by a single decoding step. */
  readonly outputChunkBytes: number;
}

/** One validated step. Cumulative decoded work includes replay. */
export interface BzipStreamStepType {
  /** Next action at the cursor boundary, including block boundary and cooperative yield. */
  readonly status: "input" | "output" | "done" | "yield" | "block";
  /** Bytes consumed from this input offer. Resubmit the unread suffix with the same finality. */
  readonly read: number;
  /** Owned output produced by this step. */
  readonly bytes: Uint8Array;
  /** Cumulative bytes decoded, including replay during block verification. */
  readonly decodedBytes: number;
  /** Cumulative decoding work in native work units. */
  readonly steps: number;
  /** Bytes of native scratch storage reported by the decoder. */
  readonly memoryBytes: number;
  /** Decoded size of the block at a block boundary. */
  readonly blockBytes: number;
  /** Cumulative count of decoded blocks. */
  readonly blocks: number;
  /** Cumulative count of blocks whose declared CRC matched. */
  readonly verifiedBlocks: number;
  /** Decoded bytes emitted for the current block. */
  readonly blockOutput: number;
}

/** A foreign cursor owns its unread bit window across calls. */
export interface BzipStreamSessionType extends Disposable {
  /** Offer input up to the output capacity, in bytes. Keep the final flag when resubmitting a partially consumed final span. */
  step(input: Uint8Array, capacity: number, final: boolean): BzipStreamStepType | Promise<BzipStreamStepType>;
  /** Await retirement when the cursor is owned by a Worker. */
  close?(reason?: unknown): Promise<void>;
}

/** Open a resumable BZip2 decoder with explicit memory and work ceilings. */
export type CreateBzipStreamSession = (limits: BzipStreamLimitsType) => BzipStreamSessionType;

/** A reusable private Wasm slot returning owned alphabet and symbol arrays. */
export interface BzipBlockWriterType extends Disposable {
  /** Prepare one independently owned encoded block within the supplied work budget. */
  prepare(input: Uint8Array, maxSteps: number): { readonly block: BzipEncodedBlockType; readonly steps: number };
}

/** Open a bounded writer for independently prepared BZip2 blocks. */
export type CreateBzipBlockWriter = (maxBlockBytes: number) => BzipBlockWriterType;

const blockHeader = 24;

/** Worst little-endian record for the admitted plaintext extent. */
export function bzipBlockRecordBytes(length: number): number {
  return blockHeader + 256 + 2 * (bzipTransformCapacity(length) + 1);
}

/** Read the record before Wasm releases its temporary output. The returned arrays are owned by JavaScript. */
export function readBzipPreparedBlock(record: Uint8Array, length: number, maxSteps: number) {
  if (record.length < blockHeader) throw new TypeError("Incomplete BZip2 preparation record.");
  const view = new DataView(record.buffer, record.byteOffset, record.length);
  const origin = view.getUint32(0, true);
  const checksum = view.getUint32(4, true);
  const letters = view.getUint32(8, true);
  const count = view.getUint32(12, true);
  const steps = Number(view.getBigUint64(16, true));
  const extent = bzipTransformCapacity(length);
  const offset = blockHeader + letters;
  if (
    origin >= extent || !letters || letters > 256 || !count || count > extent + 1 ||
    record.length !== offset + 2 * count || !Number.isSafeInteger(steps) || steps > maxSteps
  ) throw new TypeError("Invalid BZip2 preparation record.");
  const alphabet = record.slice(blockHeader, offset);
  const symbols = new Uint16Array(count);
  for (let i = 0; i < count; i++) symbols[i] = view.getUint16(offset + 2 * i, true);
  if (
    alphabet.some((byte, index) => index > 0 && byte <= alphabet[index - 1]!) ||
    symbols[count - 1] !== letters + 1 ||
    symbols.some((symbol, index) => index + 1 < count && symbol > letters)
  ) throw new TypeError("Invalid BZip2 preparation symbols.");
  return { steps, block: { origin, checksum, alphabet, symbols } };
}

/** Limits for the fixed 64 KiB plaintext block writer and its output staging. */
export type BzipWriterLimitsType = Omit<BzipStreamLimitsType, "maxBlockBytes">;

/** Cumulative progress for a bounded BZh1 writer. Every successful step can return bytes. */
export interface BzipWriteStepType {
  /** Next action after this step. Supply input, drain output, resume yielded work, or stop at completion. */
  readonly status: "input" | "output" | "done" | "yield";
  /** Number of bytes consumed from the input span offered to this step. Resubmit any unread suffix. */
  readonly read: number;
  /** Owned bytes produced during this step. A productive step may leave an unread input suffix. */
  readonly bytes: Uint8Array;
  /** Cumulative bytes consumed by this session, including format framing on decode. */
  readonly inputBytes: number;
  /** Cumulative bytes produced by this session. */
  readonly outputBytes: number;
  /** Cumulative algorithm work measured in implementation work units. */
  readonly steps: number;
  /** Bytes of native working storage reported by the encoder. */
  readonly memoryBytes: number;
  /** Cumulative number of completed blocks. */
  readonly blocks: number;
  /** Peak simultaneous native preparations, when a threaded cursor supplied the step. */
  readonly lanes?: number;
}

/** Owns one Rust writer. Dispose after completion or early stop. */
export interface BzipWriterType extends Disposable {
  /** Offer input up to the output capacity, in bytes. Keep the final flag when resubmitting a partially consumed final span. */
  step(input: Uint8Array, capacity: number, final: boolean): BzipWriteStepType;
}

/** Open an incremental BZip2 encoder with fixed lifetime budgets. */
export type CreateBzipWriter = (limits: BzipWriterLimitsType) => BzipWriterType;
/** Open an incremental encoder that prepares blocks on native threads and writes them in input order. */
export type CreateBzipThreadedWriter = (limits: BzipWriterLimitsType, workers: number) => BzipWriterType;

export function admitBzipWorkers(workers: number): number {
  if (!Number.isInteger(workers) || workers < 1 || workers > 4) {
    throw new RangeError("BZip2 native writing requires one to four lanes.");
  }
  return workers;
}

/** Limits for one buffered native read. The caller bounds the returned output span. */
export interface BzipParallelOptionsType extends Omit<FormatLimitsType, "ledger" | "maxRequests"> {
  /** Maximum working size of one block, in bytes. */
  readonly maxBlockBytes?: number;
  /** Maximum number of blocks admitted over the whole operation. */
  readonly maxBlocks?: number;
  /** Maximum number of bytes admitted for native working storage. */
  readonly maxMemoryBytes?: number;
  /** Maximum amount of algorithm work admitted in native work units. */
  readonly maxSteps?: number;
  /** One to four lanes including the parsing thread. Defaults to two. */
  readonly workers?: number;
}

/** Complete plaintext and receipts after every replay worker has joined. */
export interface BzipParallelResultType extends Omit<BzipStreamStepType, "status" | "read" | "blockOutput"> {
  /** Total compressed bytes consumed by the parallel decoder. */
  readonly sourceBytes: number;
  /** Lanes admitted by the workspace limit, including the parsing thread. */
  readonly lanes: number;
}

/** Decode an owned result using independent block work within source, output and memory budgets. */
export type ReadBzipParallel = (
  input: Uint8Array,
  capacity: number,
  options?: BzipParallelOptionsType,
) => BzipParallelResultType;

/** Limits for a bounded native BZh1 member write over a complete plaintext span. */
export type BzipParallelWriteOptionsType = Omit<BzipParallelOptionsType, "maxBlockBytes">;

/** Complete owned output and cumulative receipt after every native thread has joined. */
export interface BzipParallelWriteResultType extends Omit<BzipWriteStepType, "status" | "read"> {
  /** Peak simultaneous preparations. Empty members use zero lanes. */
  readonly lanes: number;
}

/** Encode independent blocks on native threads and assemble them as an ordered BZip2 stream. */
export type WriteBzipParallel = (
  input: Uint8Array,
  capacity: number,
  options?: BzipParallelWriteOptionsType,
) => BzipParallelWriteResultType;

export function packBzipLimits(limits: BzipStreamLimitsType): Uint8Array<ArrayBuffer> {
  const words = [
    limits.maxSourceBytes,
    limits.maxDecodedBytes,
    limits.maxOutputBytes,
    limits.maxBlockBytes,
    limits.maxBlocks,
    limits.maxMemoryBytes,
    limits.maxSteps,
    limits.outputChunkBytes,
  ];
  const bytes = new Uint8Array(bzipLimitBytes);
  const view = new DataView(bytes.buffer);
  words.forEach((value, index) => {
    assertInteger(value, "BZip2 stream limit");
    view.setBigUint64(index * 8, BigInt(value), true);
  });
  if (
    limits.maxBlockBytes > 900000 || limits.maxBlocks > 65536 || limits.maxMemoryBytes > 16 * 1024 * 1024 ||
    limits.maxSteps > 1024 * 1024 * 1024 || limits.outputChunkBytes > extent
  ) {
    throw new RangeError("BZip2 native stream limits exceed the implementation bounds.");
  }
  return bytes;
}

export function admitBzipStep(input: Uint8Array, capacity: number, final: boolean): Uint8Array {
  if (!isBytes(input) || typeof final !== "boolean") throw new TypeError("Invalid BZip2 stream input.");
  const bytes = toView(input);
  assertInteger(capacity, "BZip2 output capacity");
  if (bytes.length > extent || capacity > extent) throw new RangeError("BZip2 input and output spans exceed 64 KiB.");
  return bytes;
}

/** The writer reuses the reader's limit record with a fixed plaintext block size. */
export function packBzipWriterLimits(limits: BzipWriterLimitsType): Uint8Array<ArrayBuffer> {
  return packBzipLimits({ ...limits, maxBlockBytes: extent });
}

/** Validate the caller's extents before either the host or addon allocates output. */
export function admitBzipParallel(input: Uint8Array, capacity: number, options: BzipParallelOptionsType = {}) {
  if (!isBytes(input)) throw new TypeError("Invalid BZip2 input.");
  const bytes = toView(input);
  const limits = resolveLimits(options);
  assertInteger(capacity, "BZip2 output capacity");
  const workers = options.workers ?? 2;
  if (
    !Number.isInteger(workers) || workers < 1 || workers > 4 ||
    bytes.length > 0xffff_ffff || capacity > 0xffff_ffff
  ) {
    throw new RangeError("BZip2 buffered spans or worker count are out of range.");
  }
  if (bytes.length > limits.maxSourceBytes || capacity > limits.maxOutputBytes) {
    throw new FormatError("budget-exceeded", "BZip2 native buffered spans exceed admitted work.");
  }
  const memory = options.maxMemoryBytes ?? 8 * 1024 * 1024;
  const maxBlocks = options.maxBlocks ?? 4096;
  const maxSteps = options.maxSteps ?? 256 * 1024 * 1024;
  const packed = packBzipLimits({
    ...limits,
    maxBlockBytes: options.maxBlockBytes ?? 900000,
    maxBlocks,
    maxMemoryBytes: memory,
    maxSteps,
    outputChunkBytes: 0,
  });
  return { bytes, capacity, packed, workers, memory, maxBlocks, maxSteps, maxDecodedBytes: limits.maxDecodedBytes };
}

/** Reject an invalid fixed-block write before allocating its destination. */
export function admitBzipParallelWrite(
  input: Uint8Array,
  capacity: number,
  options: BzipParallelWriteOptionsType = {},
) {
  const request = admitBzipParallel(input, capacity, { ...options, maxBlockBytes: extent });
  if (
    capacity < 14 || request.bytes.length > request.maxDecodedBytes ||
    Math.ceil(request.bytes.length / extent) > request.maxBlocks
  ) {
    throw new FormatError("budget-exceeded", "BZip2 native buffered write exceeds admitted work.");
  }
  return request;
}

function readReceipt(receipt: Uint8Array) {
  if (receipt.length !== bzipReceiptBytes) throw new TypeError("Invalid BZip2 receipt extent.");
  const view = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength);
  return {
    read: word(0),
    written: word(1),
    decodedBytes: word(2),
    steps: word(3),
    memoryBytes: word(4),
    blockBytes: word(5),
    blocks: word(6),
    verifiedBlocks: word(7),
    lastWord: word(8),
  };

  function word(index: number): number {
    const value = Number(view.getBigUint64(index * 8, true));
    if (!Number.isSafeInteger(value)) throw new TypeError("BZip2 receipt count exceeds the safe integer range.");
    return value;
  }
}

/** Publish only a verified member and exactly the reported output extent. */
export function bzipParallelReceipt(
  code: number,
  receipt: Uint8Array,
  request: ReturnType<typeof admitBzipParallel>,
  copy: (written: number) => Uint8Array,
): BzipParallelResultType {
  if (code < 0) throw bzipStreamError(code);
  const { read, written, lastWord: lanes, ...counts } = readReceipt(receipt);
  if (
    code !== 2 || read !== request.bytes.length || written > request.capacity || written > counts.decodedBytes ||
    counts.blocks !== counts.verifiedBlocks || counts.memoryBytes > request.memory || lanes < 1 ||
    lanes > request.workers
  ) {
    throw new TypeError("Invalid BZip2 buffered progress.");
  }
  const bytes = copy(written);
  if (bytes.length !== written) throw new TypeError("Invalid BZip2 buffered output extent.");
  return { ...counts, bytes, sourceBytes: read, lanes };
}

/** Publish only a complete member and exactly the recorded output prefix after join. */
export function bzipParallelWriteReceipt(
  code: number,
  receipt: Uint8Array,
  request: ReturnType<typeof admitBzipParallelWrite>,
  copy: (written: number) => Uint8Array,
): BzipParallelWriteResultType {
  if (code < 0) throw bzipStreamError(code);
  const { read, written, decodedBytes, steps, memoryBytes, blockBytes, blocks, verifiedBlocks, lastWord: lanes } =
    readReceipt(receipt);
  if (
    code !== 2 || read !== request.bytes.length || decodedBytes !== read ||
    written < 14 || written > request.capacity || blockBytes !== extent || blocks !== Math.ceil(read / extent) ||
    verifiedBlocks !== 0 || steps > request.maxSteps || memoryBytes > request.memory ||
    (blocks ? lanes < 1 || lanes > Math.min(request.workers, blocks) : lanes !== 0)
  ) throw new TypeError("Invalid BZip2 buffered writer progress.");
  const bytes = copy(written);
  if (bytes.length !== written) throw new TypeError("Invalid BZip2 buffered writer output extent.");
  return { bytes, inputBytes: read, outputBytes: written, steps, memoryBytes, blocks, lanes };
}

/** Decode only successful receipts. Copies come after span admission. */
export function bzipStreamStep(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  final: boolean,
  copy: (written: number) => Uint8Array,
): BzipStreamStepType {
  if (code < 0) throw bzipStreamError(code);
  const status = (["input", "output", "done", "yield", "block"] as const)[code];
  if (!status) throw new TypeError("Invalid BZip2 stream status.");
  const { read, written, lastWord: blockOutput, ...counts } = readReceipt(receipt);
  const { decodedBytes, blocks, verifiedBlocks } = counts;
  if (
    read > input || written > capacity || written > decodedBytes || verifiedBlocks > blocks ||
    (status === "output" ? capacity !== 0 && written === 0 : written !== 0) ||
    (status === "input" && (read !== input || final)) ||
    (status === "done" && (read !== input || !final || blocks !== verifiedBlocks)) ||
    (status === "block" ? blockOutput === 0 || verifiedBlocks !== blocks : blockOutput !== 0)
  ) {
    throw new TypeError("Invalid BZip2 stream progress.");
  }
  const bytes = copy(written);
  if (bytes.length !== written) throw new TypeError("Invalid BZip2 output extent.");
  return { ...counts, status, read, bytes, blockOutput };
}

/** Admit the writer receipt before exposing its bytes to callers. */
export function bzipWriteStep(
  code: number,
  receipt: Uint8Array,
  input: number,
  capacity: number,
  final: boolean,
  copy: (written: number) => Uint8Array,
  workers = 0,
): BzipWriteStepType {
  if (code < 0) throw bzipStreamError(code);
  const status = (["input", "output", "done", "yield"] as const)[code];
  if (!status) throw new TypeError("Invalid BZip2 writer status.");
  // The shared record uses word seven for output bytes in the writer and verified blocks in the reader.
  const {
    read,
    written,
    decodedBytes: inputBytes,
    verifiedBlocks: outputBytes,
    steps,
    memoryBytes,
    blockBytes,
    blocks,
    lastWord,
  } = readReceipt(receipt);
  if (
    read > input || read > inputBytes || written > capacity || written > outputBytes ||
    blockBytes !== extent || lastWord > Math.min(workers, blocks) ||
    (workers > 0 && blocks > 0 && lastWord === 0) ||
    (status === "output" && written !== capacity) ||
    (status === "input" && (read !== input || final)) ||
    (status === "done" && (read !== input || !final))
  ) {
    throw new TypeError("Invalid BZip2 writer progress.");
  }
  const bytes = copy(written);
  if (bytes.length !== written) throw new TypeError("Invalid BZip2 writer output extent.");
  return {
    status,
    read,
    bytes,
    inputBytes,
    outputBytes,
    steps,
    memoryBytes,
    blocks,
    ...(workers ? { lanes: lastWord } : {}),
  };
}

/** A validated open can fail when the logical workspace does not fit the caller's memory budget. */
export function bzipStreamOpenError(): FormatError {
  return new FormatError("budget-exceeded", "BZip2 native stream could not reserve its workspace.");
}

function bzipStreamError(code: number): Error {
  switch (code) {
    case -10:
      return new FormatError("budget-exceeded", "BZip2 native stream exceeds its admitted work.");
    case -38:
      return new FormatError("checksum-mismatch", "BZip2 block CRC mismatch.");
    case -39:
      return new FormatError("checksum-mismatch", "BZip2 combined stream CRC mismatch.");
    case -40:
      return unsupported("Randomized legacy BZip2 blocks are not supported.");
    case -41:
      return unsupported("BZip2 selected profile requires zero final padding bits.");
    case -42:
      return unsupported("BZip2 concatenation and trailing bytes are not supported.");
    case -43:
      return invalid("BZip2 packed bits are truncated.");
    case -1:
    case -2:
      return new TypeError("The BZip2 stream is closed or refused the supplied span.");
    case -3:
      return new Error("The BZip2 native worker or kernel failed.");
    default:
      return invalid("BZip2 native stream framing or block metadata is invalid.");
  }
}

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
export function bzipKernelError(code: number): FormatError {
  const error = BZIP_STATUS_BASE - code;
  if (error === 8) return new FormatError("budget-exceeded", "BZip2 CPU step limit exceeded.");
  if (error === 9) return new FormatError("budget-exceeded", "Decoded byte limit exceeded.");
  const message = BZIP_ERRORS[error];
  if (message === undefined) throw new TypeError(`The BZip2 kernel returned an unknown status ${code}.`);
  return invalid(message);
}

/** The work and CRC for an in-place inverse transform, before bounded host replay. */
export interface BzipVerificationType {
  /** BZip2 CRC computed over the full expanded block. */
  readonly checksum: number;
  /** Number of decoded bytes represented by the verified block. */
  readonly expanded: number;
  /** Cumulative algorithm work measured in implementation work units. */
  readonly steps: number;
}

/** Invert and verify the occupied table prefix without expanding plaintext into a new buffer. */
export type VerifyBzipBlock = (
  table: Uint32Array,
  position: number,
  origin: number,
  frequencies: Uint32Array,
  maxSteps: number,
  maxDecoded: number,
) => BzipVerificationType;

/** Read the fixed Wasm verification receipt after a successful call and ownership handoff. */
export function readBzipVerification(
  view: DataView,
  position: number,
  maxSteps: number,
  maxDecoded: number,
): BzipVerificationType {
  const result = {
    checksum: view.getUint32(0, true),
    expanded: view.getUint32(4, true),
    steps: view.getUint32(8, true),
  };
  if (
    result.expanded > Math.min(maxDecoded, 52 * position) || result.steps !== 2 * position + result.expanded ||
    result.steps > maxSteps
  ) throw new TypeError("Invalid BZip2 Wasm verification receipt.");
  return result;
}
