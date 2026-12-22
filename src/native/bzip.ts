/** Limit and receipt encoding for the whole-member BZip2 bindings. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";
import { assertInteger } from "../integer.ts";

const extent = 65536;
export const bzipLimitBytes = 64;
export const bzipReceiptBytes = 72;

/** Limits for one Rust member and its output staging. */
export interface BzipStreamLimitsType {
  readonly maxSourceBytes: number;
  readonly maxDecodedBytes: number;
  readonly maxOutputBytes: number;
  readonly maxBlockBytes: number;
  readonly maxBlocks: number;
  readonly maxMemoryBytes: number;
  readonly maxSteps: number;
  readonly outputChunkBytes: number;
}

/** One validated step. Cumulative decoded work includes replay. */
export interface BzipStreamStepType {
  readonly status: "input" | "output" | "done" | "yield" | "block";
  readonly read: number;
  readonly bytes: Uint8Array;
  readonly decodedBytes: number;
  readonly steps: number;
  readonly memoryBytes: number;
  readonly blockBytes: number;
  readonly blocks: number;
  readonly verifiedBlocks: number;
  readonly blockOutput: number;
}

/** A foreign cursor owns its unread bit window across calls. */
export interface BzipStreamSessionType extends Disposable {
  step(input: Uint8Array, capacity: number, final: boolean): BzipStreamStepType | Promise<BzipStreamStepType>;
  /** Await retirement when the cursor is owned by a Worker. */
  close?(reason?: unknown): Promise<void>;
}

export type CreateBzipStreamSession = (limits: BzipStreamLimitsType) => BzipStreamSessionType;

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
  if (!status || receipt.length !== bzipReceiptBytes) throw new TypeError("Invalid BZip2 stream receipt.");
  const view = new DataView(receipt.buffer, receipt.byteOffset, receipt.byteLength);
  const read = word(0);
  const written = word(1);
  const decodedBytes = word(2);
  const steps = word(3);
  const memoryBytes = word(4);
  const blockBytes = word(5);
  const blocks = word(6);
  const verifiedBlocks = word(7);
  const blockOutput = word(8);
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
  return { status, read, bytes, decodedBytes, steps, memoryBytes, blockBytes, blocks, verifiedBlocks, blockOutput };

  function word(index: number): number {
    const value = Number(view.getBigUint64(index * 8, true));
    if (!Number.isSafeInteger(value)) throw new TypeError("BZip2 receipt count exceeds the safe integer range.");
    return value;
  }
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
      return new Error("The BZip2 native stream panicked.");
    default:
      return invalid("BZip2 native stream framing or block metadata is invalid.");
  }
}
