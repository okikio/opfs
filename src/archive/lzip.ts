/** Verified single-member Lzip version 1 reads over a borrowed byte source. @module */
import { createLzmaDecoder } from "./lzma.ts";
import type { LzmaLimitsType } from "./lzma.ts";
import { ArchiveBudget } from "./budget.ts";
import { ArchiveError, invalid, unsupported } from "./error.ts";
import { createView } from "./field.ts";
import { crc32 } from "../hash.ts";
import type { ByteSourceType } from "../source.ts";

export { ArchiveError } from "./error.ts";
export type { ArchiveErrorCodeType } from "./error.ts";
export type { ArchiveLedgerType, ArchiveLimitsType, ArchiveWorkType } from "./budget.ts";
export type { LzmaLimitsType } from "./lzma.ts";
export type { ByteSourceType, SourceReadOptionsType } from "../source.ts";

/**
 * Return owned decoded bytes after checking the LZMA end marker, member extent, size, and CRC32.
 * This profile accepts one version 1 member with no trailing bytes. The full decoded member is
 * retained within the output budget. The caller retains the source.
 */
export async function readLzip(source: ByteSourceType, options: LzmaLimitsType = {}): Promise<Uint8Array> {
  const policy = { ...options };
  const { size, stability } = source;
  if (!stability && !policy.allowUnverifiedSource) throw unsupported("Lzip requires stable source evidence.");
  if (size < 36) throw invalid("Truncated Lzip member.");
  const envelope = new ArchiveBudget(source, policy, policy.signal);
  const header = await envelope.read(0, 6);
  if (String.fromCharCode(...header.subarray(0, 4)) !== "LZIP") throw invalid("Missing Lzip member signature.");
  if (header[4] !== 1) throw unsupported("Only Lzip member version 1 is supported.");
  const code = header[5]!, exponent = code & 31;
  const base = 2 ** exponent;
  const dictionary = base - base / 16 * (code >>> 5);
  if (dictionary < 4096 || dictionary > 512 * 1048576) throw invalid("Invalid Lzip dictionary size.");
  const trailer = createView(await envelope.read(size - 20, 20));
  const expected = trailer.getUint32(0, true);
  const decodedSize = trailer.getBigUint64(4, true);
  if (trailer.getBigUint64(12, true) !== BigInt(size)) {
    throw invalid("Lzip member extent differs from the source size.");
  }
  if (decodedSize > BigInt(envelope.limits.maxOutputBytes) || decodedSize > BigInt(envelope.limits.maxDecodedBytes)) {
    throw new ArchiveError("budget-exceeded", "Lzip decoded size exceeds the output policy.");
  }
  const properties = new Uint8Array(5);
  properties[0] = 93;
  createView(properties).setUint32(1, dictionary, true);
  const packedSize = size - 26;
  const packed: ByteSourceType = {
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
  if (((crc ^ 0xffffffff) >>> 0) !== expected) throw new ArchiveError("checksum-mismatch", "Lzip CRC32 mismatch.");
  return output;
}
