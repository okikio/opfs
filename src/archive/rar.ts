/** Bounded physical RAR5 indexing and STORED member preview without extraction. @module */
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../format/budget.ts";
import type { ByteSource } from "../source.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";
import { createView } from "../format/field.ts";
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../format/budget.ts";
import { crc32 } from "../hash.ts";
export { FormatError } from "../format/error.ts";
export { createFormatLedger } from "../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../format/budget.ts";

/** Physical file header identity. Names remain inert archive strings, including separators. */
export interface RarEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** Entry name, as stored. */
  readonly name: string;
  /** Entry type. */
  readonly kind: "file" | "directory" | "special";
  /** Byte offset of the packed data in the archive. */
  readonly offset: number;
  /** Size of the packed data in bytes. */
  readonly packedSize: number;
  /** Unpacked size in bytes. */
  readonly size: number;
  /** False when the header marks the unpacked size as unknown. */
  readonly sizeKnown: boolean;
  /** Host OS number from the header. */
  readonly host: number;
  /** Raw file attributes from the header. */
  readonly attributes: number;
  /** Compression method number. */
  readonly method: number;
  /** Compression algorithm version. */
  readonly version: number;
  /** True when the entry data is encrypted. */
  readonly encrypted: boolean;
  /** True when the entry depends on the data of earlier entries. */
  readonly solid: boolean;
  /** True when the entry continues in another volume. */
  readonly split: boolean;
  /** Types of the extra records of the header. */
  readonly extraTypes: readonly number[];
  /** CRC-32 of the unpacked data, when the header gives one. */
  readonly crc32?: number;
  /** True when this reader can return the entry data. */
  readonly readable: boolean;
  /** Reasons why the reader cannot return the data. */
  readonly restrictions: readonly string[];
}
/** These index limits supplement the ordinary byte/request ledger. */
export interface RarOpenOptionsType extends FormatLimitsType {
  /** All physical headers, including main, services and end. Default 100,000. */
  readonly maxHeaders?: number;
  /** Aggregate encoded header bytes, including CRC and size fields. Default 8 MiB. */
  readonly maxHeaderBytes?: number;
  /** Retained file names in encoded UTF-8 bytes. Default 1 MiB. */
  readonly maxNamesBytes?: number;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
/** CRC-present members are fully scanned by default, even for a small selected interval. */
export interface RarReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Check the CRC-32 when the read covers the whole entry. */
  readonly verify?: boolean;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
/** CRC is accidental-corruption evidence, never authentication. */
export interface RarReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** `crc32-verified` after a whole-entry check, `pending` for a partial read, `not-provided` when the header gives no CRC. */
  readonly integrity: "crc32-verified" | "pending" | "not-provided";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}
/** Original-header index. Quick-open caches and service bodies are never authoritative here. */
export interface RarArchive {
  /** Entries in the order of the file. */
  readonly entries: readonly RarEntryType[];
  /** Count of service headers, such as comments, that the reader skipped. */
  readonly services: number;
  /** Each header CRC-32 was checked. */
  readonly metadata: "header-crc32-verified";
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /** Identity and stability of the byte source that the reader uses. */
  readonly source: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: RarReadOptionsType): Promise<RarReadType>;
}

/** RAR permits overallocated vints. The tenth byte may carry only bit 63. */
class Cursor {
  at = 0;
  readonly bytes: Uint8Array;
  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
  }
  vint(): number {
    let result = 0n;
    for (let byte = 0; byte < 10; byte++) {
      const next = this.take(1)[0]!;
      if (byte === 9 && (next & 0xfe)) throw invalid("RAR vint exceeds 64 bits.");
      result |= BigInt(next & 127) << BigInt(byte * 7);
      if (!(next & 128)) return toSafeInteger(result, "RAR integer");
    }
    throw invalid("RAR vint has no terminator.");
  }
  take(count: number): Uint8Array {
    if (count > this.bytes.length - this.at) throw invalid("RAR header field is truncated.");
    const bytes = this.bytes.subarray(this.at, this.at + count);
    this.at += count;
    return bytes;
  }
  uint32(): number {
    return createView(this.take(4)).getUint32(0, true);
  }
  end(): void {
    if (this.at !== this.bytes.length) throw invalid("RAR header has uninterpreted fields.");
  }
}
/** Parse every record envelope, even after finding an encryption/redirection marker.
 * Optional record bodies are opaque; their presence never grants decoding authority. */
function extras(bytes: Uint8Array, budget: FormatBudget): readonly number[] {
  const cursor = new Cursor(bytes);
  const types: number[] = [];
  const seen = new Set<number>();
  while (cursor.at < bytes.length) {
    const record = new Cursor(cursor.take(cursor.vint()));
    const type = record.vint();
    if (seen.has(type)) throw unsupported("Duplicate RAR extra record types are outside this profile.");
    budget.decoded(16);
    seen.add(type);
    types.push(type);
  }
  return Object.freeze(types);
}
/** Combines two optional signals into one that aborts when either aborts. */
function signalOf(left: AbortSignal | undefined, right: AbortSignal | undefined): AbortSignal | undefined {
  return left && right ? AbortSignal.any([left, right]) : left ?? right;
}

/** Index a single physical RAR5 archive. The borrowed source is never closed or cancelled. */
export async function openRar(input: ByteSource, supplied: RarOpenOptionsType = {}): Promise<RarArchive> {
  const options = { ...supplied };
  const { size, identity, stability } = input;
  assertInteger(size, "RAR source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown RAR source stability.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("RAR identity must be a bounded string.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported("RAR requires stable source evidence.");
  }
  const source: ByteSource = {
    size,
    read: input.read.bind(input),
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  };
  const maximum = {
    headers: options.maxHeaders ?? 100000,
    bytes: options.maxHeaderBytes ?? 8 * 1024 * 1024,
    names: options.maxNamesBytes ?? 1024 * 1024,
  };
  for (const [label, value] of Object.entries(maximum)) assertInteger(value, `RAR maximum ${label}`);
  const local = createFormatLedger(options);
  const opening = options.ledger;
  const lifetime: FormatLedger = {
    reserve(kind, count) {
      local.reserve(kind, count);
      opening?.reserve(kind, count);
    },
    inspect: () => local.inspect(),
  };
  const budget = new FormatBudget(source, { ...options, ledger: lifetime }, options.signal);
  const signature = await budget.read(0, 8);
  if (![82, 97, 114, 33, 26, 7, 1, 0].every((value, at) => signature[at] === value)) {
    throw unsupported("Only RAR5 signatures at offset zero are supported.");
  }
  budget.decoded(8);
  const entries: RarEntryType[] = [];
  const lookup = new Map<number, RarEntryType>();
  let offset = 8;
  let headers = 0;
  let headerBytes = 0;
  let names = 0;
  let main = false;
  let ended = false;
  let services = 0;
  while (offset < size) {
    if (++headers > maximum.headers) throw new FormatError("budget-exceeded", "RAR header count exceeds policy.");
    const prefix = await budget.read(offset, 5);
    const expectedCrc = createView(prefix).getUint32(0, true);
    const encoded = [prefix[4]!];
    while (encoded[encoded.length - 1]! & 128) {
      if (encoded.length === 3) throw invalid("RAR header size exceeds its three-byte field.");
      encoded.push((await budget.read(offset + 4 + encoded.length, 1))[0]!);
    }
    const bodySize = new Cursor(Uint8Array.from(encoded)).vint();
    const fullSize = 4 + encoded.length + bodySize;
    if (fullSize > maximum.bytes - headerBytes) {
      throw new FormatError("budget-exceeded", "RAR header bytes exceed policy.");
    }
    headerBytes += fullSize;
    budget.decoded(fullSize);
    const bodyOffset = toSafeInteger(BigInt(offset) + BigInt(4 + encoded.length), "RAR integer");
    const body = await budget.read(bodyOffset, bodySize);
    const state = crc32(body, crc32(Uint8Array.from(encoded)));
    if (((state ^ 0xffffffff) >>> 0) !== expectedCrc) {
      throw new FormatError("checksum-mismatch", "RAR physical header CRC32 mismatch.");
    }
    const cursor = new Cursor(body);
    const type = cursor.vint();
    const flags = cursor.vint();
    if (flags > 0x7f) throw unsupported("RAR common header flags exceed the supported profile.");
    const extraSize = flags & 1 ? cursor.vint() : 0;
    const packedSize = flags & 2 ? cursor.vint() : 0;
    if (extraSize > body.length - cursor.at) throw invalid("RAR extra area overlaps its common fields.");
    const fields = new Cursor(body.subarray(cursor.at, body.length - extraSize));
    const types = extras(body.subarray(body.length - extraSize), budget);
    const dataOffset = toSafeInteger(BigInt(bodyOffset) + BigInt(bodySize), "RAR integer");
    const next = BigInt(dataOffset) + BigInt(packedSize);
    if (next > BigInt(size)) throw invalid("RAR data extent exceeds the source.");
    if (type === 4) throw unsupported("Encrypted RAR headers are unsupported.");
    if (!main && type !== 1) throw invalid("RAR main header must precede other blocks.");
    if (type === 1) {
      if (main || flags & 0x7a) throw unsupported("RAR main header layout is outside this profile.");
      const archiveFlags = fields.vint();
      if (archiveFlags > 0x1f || archiveFlags & 7) {
        throw unsupported("RAR volume or solid archive profile is unsupported.");
      }
      fields.end();
      main = true;
    } else if (type === 2 || type === 3) {
      const fileFlags = fields.vint();
      if (fileFlags > 15) throw unsupported("RAR file flags exceed the supported profile.");
      const unpackedSize = fields.vint();
      const attributes = fields.vint();
      if (fileFlags & 2) fields.uint32();
      const checksum = fileFlags & 4 ? fields.uint32() : undefined;
      const compression = fields.vint();
      const host = fields.vint();
      const nameBytes = fields.take(fields.vint());
      fields.end();
      if (type === 2 && nameBytes.length > maximum.names - names) {
        throw new FormatError("budget-exceeded", "RAR retained names exceed policy.");
      }
      const name = new TextDecoder("utf-8", { fatal: true }).decode(nameBytes);
      if (!name.length || name.includes("\0")) throw invalid("RAR name is empty or contains NUL.");
      if (type === 3) services++;
      else {
        names += nameBytes.length;
        budget.decoded(96 + nameBytes.length + types.length * 8);
        const version = compression & 63;
        const method = (compression >>> 7) & 7;
        const dictionary = (compression >>> 10) & 31;
        const solid = Boolean(compression & 64);
        const encrypted = types.includes(1);
        const split = Boolean(flags & 24);
        const directory = Boolean(fileFlags & 1);
        const special = types.includes(5) || host === 1 && (attributes & 0xf000) !== 0 &&
            (attributes & 0xf000) !== (directory ? 0x4000 : 0x8000);
        const kind = special ? "special" : directory ? "directory" : "file";
        const restrictions: string[] = [];
        if (kind !== "file") restrictions.push(kind);
        if (method !== 0) restrictions.push("compression");
        if (
          version > 1 || compression > 0x1fffff || version === 0 && compression > 0x7fff ||
          dictionary > (version === 0 ? 15 : 23)
        ) {
          restrictions.push("codec-flags");
        }
        if (encrypted) restrictions.push("encryption");
        if (solid || flags & 32) restrictions.push("dependency");
        if (split) restrictions.push("split-volume");
        if (fileFlags & 8) restrictions.push("unknown-size");
        if (host > 1 || attributes > 0xffffffff) restrictions.push("host");
        if (types.some((value) => value < 1 || value > 6)) restrictions.push("extra-record");
        if (method === 0 && !encrypted && !(fileFlags & 8) && packedSize !== unpackedSize) {
          restrictions.push("stored-size");
        }
        const entry: RarEntryType = Object.freeze({
          id: offset,
          name,
          kind,
          offset: dataOffset,
          packedSize,
          size: unpackedSize,
          sizeKnown: !(fileFlags & 8),
          host,
          attributes,
          method,
          version,
          encrypted,
          solid,
          split,
          extraTypes: types,
          ...(checksum === undefined ? {} : { crc32: checksum }),
          readable: restrictions.length === 0,
          restrictions: Object.freeze(restrictions),
        });
        entries.push(entry);
        lookup.set(offset, entry);
      }
    } else if (type === 5) {
      if (fields.vint() !== 0 || flags & 0x7b) {
        throw unsupported("RAR end-volume flags or extra fields are unsupported.");
      }
      fields.end();
      if (next !== BigInt(size)) throw unsupported("This RAR profile requires EOF immediately after the end header.");
      ended = true;
    } else throw unsupported(`RAR header type ${type} is unsupported.`);
    offset = toSafeInteger(next, "RAR integer");
    if (ended) break;
  }
  if (!main || !ended) throw invalid("RAR main or end header is missing.");
  const archive: RarArchive = {
    entries: Object.freeze(entries),
    services,
    metadata: "header-crc32-verified",
    work: budget.inspect(),
    source: Object.freeze({ ...(identity === undefined ? {} : { identity }), stability: stability ?? "unverified" }),
    async read(id, supplied = {}) {
      const opts = { ...supplied };
      assertInteger(id, "RAR entry ID");
      const entry = lookup.get(id);
      if (!entry) throw new RangeError("Unknown RAR entry ID.");
      if (!entry.readable) throw unsupported(`RAR member cannot be read: ${entry.restrictions.join(", ")}.`);
      const start = opts.offset ?? 0;
      const length = opts.length ?? entry.size - start;
      assertInteger(start, "RAR selected offset");
      assertInteger(length, "RAR selected length");
      if (start > entry.size || length > entry.size - start) throw new RangeError("RAR selection exceeds member.");
      const signal = signalOf(options.signal, opts.signal);
      const extra = opts.ledger;
      const target: FormatLedger = {
        reserve(kind, count) {
          lifetime.reserve(kind, count);
          if (extra && extra !== opening) extra.reserve(kind, count);
        },
        inspect: () => lifetime.inspect(),
      };
      const verify = opts.verify !== false && entry.crc32 !== undefined;
      const total = verify ? entry.size : length;
      const requests = total ? verify ? Math.ceil(total / 65536) : 1 : 0;
      // Known physical costs are admitted before selected allocation. Credits prevent
      // FormatBudget's actual reads from charging the same ledger a second time.
      let sourceCredit = total;
      let requestCredit = requests;
      const ledger: FormatLedger = {
        reserve(kind, count) {
          if (kind === "sourceBytes" && count <= sourceCredit) sourceCredit -= count;
          else if (kind === "requests" && count <= requestCredit) requestCredit -= count;
          else target.reserve(kind, count);
        },
        inspect: () => target.inspect(),
      };
      const work = new FormatBudget(source, { ...opts, ledger }, signal);
      signal?.throwIfAborted();
      if (total > work.limits.maxSourceBytes || requests > work.limits.maxRequests) {
        throw new FormatError("budget-exceeded", "RAR selected source work exceeds policy.");
      }
      work.decoded(total);
      work.output(length);
      target.reserve("sourceBytes", total);
      target.reserve("requests", requests);
      const bytes = new Uint8Array(length);
      let state = 0xffffffff;
      if (verify) {
        for (let at = 0; at < entry.size;) {
          const chunk = await work.read(entry.offset + at, Math.min(65536, entry.size - at));
          state = crc32(chunk, state);
          const from = Math.max(start, at);
          const to = Math.min(start + length, at + chunk.length);
          if (to > from) bytes.set(chunk.subarray(from - at, to - at), from - start);
          at += chunk.length;
        }
        if (((state ^ 0xffffffff) >>> 0) !== entry.crc32) {
          throw new FormatError("checksum-mismatch", "RAR member CRC32 mismatch.");
        }
      } else if (length) bytes.set(await work.read(entry.offset + start, length));
      signal?.throwIfAborted();
      return {
        bytes,
        integrity: verify ? "crc32-verified" : entry.crc32 === undefined ? "not-provided" : "pending",
        work: work.inspect(),
      };
    },
  };
  options.signal?.throwIfAborted();
  return Object.freeze(archive);
}
