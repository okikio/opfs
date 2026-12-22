/** Indexed and verified Lzip version 1 reads over a borrowed byte source. @module */
import { createLzmaDecoder } from "../../codec/lzma/mod.ts";
import type { LzmaLimitsType } from "../../codec/lzma/mod.ts";
import { crc32 } from "../../hash.ts";
import { FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import { type ByteSource, createByteSource } from "../../source.ts";
import { toRequestBytes } from "../../bytes.ts";
import { admitLzipBytes, checkLzipLength, lzipBufferedBytes } from "../../native/lzip.ts";
import type { NativeOptionsType } from "../../native/types.ts";

export { FormatError } from "../../format/error.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
export type { LzmaLimitsType } from "../../codec/lzma/mod.ts";
export type { ByteSource, SourceReadOptionsType } from "../../source.ts";
export { type LzipBufferedWriteOptionsType, type LzipWriteOptionsType, writeLzip, writeLzipBuffered } from "./write.ts";
export { type LzipWriteWorkerOptionsType, serveLzipWriteWorker, writeLzipWorkers } from "./worker.ts";

/** Limits and optional backend for a complete member already in memory. */
export interface LzipBufferedOptionsType extends NativeOptionsType {
  /** Maximum decoded bytes. Defaults to 16 MiB. The buffered ceiling is 64 MiB. */
  readonly maxOutputBytes?: number;
}

/** Verify one complete member and return its owned bytes. Use {@link readLzip} for a range source. */
export async function readLzipBuffered(
  source: Uint8Array,
  { maxOutputBytes = 16 * 1024 * 1024, native }: LzipBufferedOptionsType = {},
): Promise<Uint8Array> {
  checkLzipLength(maxOutputBytes);
  const bytes = toRequestBytes(admitLzipBytes(source));
  if (!native?.readLzipMember) {
    return await readLzip(createByteSource(bytes), {
      maxSourceBytes: lzipBufferedBytes,
      maxOutputBytes,
      ...(native ? { native } : {}),
    });
  }
  if (bytes.length < 36) throw invalid("Truncated Lzip member.");
  const trailer = createView(bytes.subarray(bytes.length - 20));
  if (trailer.getBigUint64(12, true) !== BigInt(bytes.length)) {
    throw invalid("Lzip member extent differs from the source size.");
  }
  const decoded = trailer.getBigUint64(4, true);
  if (decoded > BigInt(maxOutputBytes)) {
    throw new FormatError("budget-exceeded", "Lzip decoded size exceeds the output policy.");
  }
  return native.readLzipMember(bytes, Number(decoded));
}

/**
 * Return owned decoded bytes after checking the LZMA end marker, member extent, size, and CRC32.
 * This profile accepts one version 1 member with no trailing bytes. The full decoded member is
 * retained within the output budget. The caller retains the source.
 */
export async function readLzip(source: ByteSource, options: LzmaLimitsType = {}): Promise<Uint8Array> {
  const policy = { ...options };
  const { size, stability } = source;
  if (!stability && !policy.allowUnverifiedSource) throw unsupported("Lzip requires stable source evidence.");
  if (size < 36) throw invalid("Truncated Lzip member.");
  const envelope = new FormatBudget(source, policy, policy.signal);
  const dictionary = dictionarySize(await envelope.read(0, 6));
  const trailer = createView(await envelope.read(size - 20, 20));
  const expected = trailer.getUint32(0, true);
  const decodedSize = trailer.getBigUint64(4, true);
  if (trailer.getBigUint64(12, true) !== BigInt(size)) {
    throw invalid("Lzip member extent differs from the source size.");
  }
  if (decodedSize > BigInt(envelope.limits.maxOutputBytes) || decodedSize > BigInt(envelope.limits.maxDecodedBytes)) {
    throw new FormatError("budget-exceeded", "Lzip decoded size exceeds the output policy.");
  }
  const properties = new Uint8Array(5);
  properties[0] = 93;
  createView(properties).setUint32(1, dictionary, true);
  const packedSize = size - 26;
  const packed: ByteSource = {
    size: packedSize,
    ...(stability === undefined ? {} : { stability }),
    // LZMA admits reads against this exact payload extent. The shared ledger still sees physical reads.
    read: (offset, length, request) => source.read(offset + 6, length, request),
  };
  const decoder = createLzmaDecoder(packed, {
    ...policy,
    format: "raw-lzma1",
    marker: "required",
    size: Number(decodedSize),
    properties,
    maxSourceBytes: envelope.limits.maxSourceBytes - 26,
    maxRequests: envelope.limits.maxRequests - 2,
  });
  void decoder.finished.catch(() => {});
  const output = new Uint8Array(Number(decodedSize));
  let crc = 0xffffffff, written = 0;
  for await (const bytes of decoder.stream) {
    output.set(bytes, written);
    crc = crc32(bytes, crc);
    written += bytes.length;
  }
  const result = await decoder.finished;
  if (result.termination !== "end-marker" || written !== output.length) throw invalid("Incomplete Lzip member.");
  if (((crc ^ 0xffffffff) >>> 0) !== expected) throw new FormatError("checksum-mismatch", "Lzip CRC32 mismatch.");
  return output;
}

/** Validate the member framing and return the exact LZMA dictionary size. */
function dictionarySize(header: Uint8Array): number {
  if (String.fromCharCode(...header.subarray(0, 4)) !== "LZIP") throw invalid("Missing Lzip member signature.");
  if (header[4] !== 1) throw unsupported("Only Lzip member version 1 is supported.");
  const code = header[5]!, exponent = code & 31;
  const base = 2 ** exponent;
  const dictionary = base - base / 16 * (code >>> 5);
  if (dictionary < 4096 || dictionary > 512 * 1048576) throw invalid("Invalid Lzip dictionary size.");
  return dictionary;
}

/** A member's declared location and size. Its payload is checked only when read. */
export interface LzipMemberType {
  /** First compressed byte in the source, including the member header. */
  readonly offset: number;
  /** Complete compressed extent, including header and trailer. */
  readonly packedBytes: number;
  /** Unverified decoded size declared in the member trailer. */
  readonly decodedBytes: bigint;
}

/** Index a strict sequence of version 1 members and verify selected members independently. */
export interface LzipIndexType {
  /** Structural member locations in on-disk order. */
  readonly members: readonly LzipMemberType[];
  /** Decode and check the member at its zero-based index. */
  read(index: number): Promise<Uint8Array>;
}

/**
 * Walk Lzip member trailers from the end and return their locations in file order.
 *
 * Opening reads each fixed header and trailer. The trailer declares the compressed
 * extent and decoded size. Reading one member verifies its end marker, length, and
 * CRC32 without decoding preceding members. The output and decoder limits apply to
 * each selected read. To cap work across opening and multiple reads, pass a shared
 * archive ledger. The caller retains the source.
 *
 * The input must contain only complete version 1 members, without trailing data.
 */
export async function openLzip(source: ByteSource, options: LzmaLimitsType = {}): Promise<LzipIndexType> {
  const policy = { ...options };
  const { size, stability } = source;
  if (!stability && !policy.allowUnverifiedSource) throw unsupported("Lzip requires stable source evidence.");
  const budget = new FormatBudget(source, policy, policy.signal);
  if (size < 36) throw invalid("Truncated Lzip member.");
  const members: LzipMemberType[] = [];
  let end = size;
  while (end > 0) {
    if (end < 36) throw invalid("Truncated Lzip member.");
    const trailer = createView(await budget.read(end - 20, 20));
    const extent = trailer.getBigUint64(12, true);
    if (extent < 36n || extent > BigInt(end)) throw invalid("Invalid Lzip member extent.");
    const packedBytes = Number(extent);
    const offset = end - packedBytes;
    const decodedBytes = trailer.getBigUint64(4, true);
    dictionarySize(await budget.read(offset, 6));
    members.push(Object.freeze({ offset, packedBytes, decodedBytes }));
    end = offset;
  }
  members.reverse();
  return {
    members: Object.freeze(members),
    async read(index) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= members.length) {
        throw new RangeError("Lzip member index is out of range.");
      }
      const { offset, packedBytes } = members[index]!;
      return await readLzip({
        size: packedBytes,
        ...(stability === undefined ? {} : { stability }),
        read: (start, length, request) => source.read(offset + start, length, request),
      }, policy);
    },
  };
}

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";
export type { LzipWorkerOptionsType } from "./order.ts";
export type { LzipWorkerBackendType, LzipWorkerKernelType } from "./worker.ts";
