/** Bounded single-volume ARJ headers and STORED member previews. @module */
import type { ByteSource } from "../source.ts";
import { assertInteger, createFormatLedger, FormatBudget } from "../format/budget.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";
import { createView } from "../format/field.ts";
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../format/budget.ts";
import { crc32 } from "../hash.ts";
export { FormatError } from "../format/error.ts";
export { createFormatLedger } from "../format/budget.ts";
export type { FormatErrorCodeType } from "../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../format/budget.ts";

/** One physical file record. Names and comments are inert metadata, never host paths. */
export interface ArjEntryType {
  /** Position of the entry in the archive, from 0. */
  readonly id: number;
  /** Entry name, decoded as text. */
  readonly name: string;
  /** Entry comment, decoded as text. */
  readonly comment: string;
  /** Each access returns an independent owned copy of the original encoded field. */
  readonly rawName: Uint8Array;
  /** Entry comment bytes, as stored. */
  readonly rawComment: Uint8Array;
  /** Entry type. */
  readonly kind: "file" | "directory";
  /** ARJ compression method number. */
  readonly method: number;
  /** True when this reader can decode the entry data. */
  readonly readable: boolean;
  /** Byte offset of the local header in the archive. */
  readonly headerOffset: number;
  /** Size of the local header in bytes. */
  readonly headerSize: number;
  /** Byte offset of the entry data in the archive. */
  readonly offset: number;
  /** Size of the original data in bytes. */
  readonly size: number;
  /** Size of the stored data in bytes. */
  readonly storedSize: number;
  /** CRC-32 of the original data, from the header. */
  readonly crc32: number;
  /** The CRC-32 of the header was checked. */
  readonly headerIntegrity: "crc32-verified";
  /** Host OS number from the header. */
  readonly host: number;
  /** ARJ version that wrote the entry. */
  readonly version: number;
  /** Lowest ARJ version that can extract the entry. */
  readonly minimumVersion: number;
  /** Raw host-specific mode and timestamp integers; no UTC or POSIX interpretation is implied. */
  readonly mode: number;
  /** Modification time: the raw 32-bit MS-DOS date and time from the header. */
  readonly modified: number;
  /** Access time as a raw MS-DOS date and time, when the extended header gives one. */
  readonly accessed?: number;
  /** Creation time as a raw MS-DOS date and time, when the extended header gives one. */
  readonly created?: number;
  /** File flag byte retained with its file-header meaning, not the main-header meaning. */
  readonly flags: number;
}
/** Captured opening authority persists across later reads and nested member sources. */
export interface ArjOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default: 100,000 physical member records, including directories. */
  readonly maxEntries?: number;
  /** Default: 8 MiB of total serialized headers inspected while opening. */
  readonly maxHeaderBytes?: number;
  /** Default: 65,535 bytes for one basic header body, excluding framing and CRC. */
  readonly maxEntryHeaderBytes?: number;
  /** Default: 4,096 raw bytes and decoded UTF-8 bytes per name or comment. */
  readonly maxNameBytes?: number;
  /** Default is strict ASCII. A different interpretation receives an owned copy. */
  readonly decodeName?: (bytes: Uint8Array, role: "name" | "comment") => string;
  /** Default: false. Source identity does not establish replay stability. */
  readonly allowUnverifiedSource?: boolean;
}
/** Verification scans all bytes of the selected member, including an unselected suffix. */
export interface ArjReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte of the entry to read. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the entry. */
  readonly length?: number;
  /** Default: true. A complete selection always verifies CRC32, even if false. */
  readonly verify?: boolean;
}
/** Member CRC32 covers payload bytes, not names, freshness, or publisher identity. */
export interface ArjReadType {
  /** The entry bytes. The caller owns them. */
  readonly bytes: Uint8Array;
  /** `crc32-verified` when the read covered the whole entry and the CRC matched. `pending` for a partial read. */
  readonly integrity: "crc32-verified" | "pending";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}
/** Additional lifetime limits and cancellation for a nested exact-range member source. */
export interface ArjMemberOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
/** The archive borrows its original source; it acquires no closeable resources. */
export interface ArjArchive {
  /** Decoded main-header name and comment. They are inert metadata. */
  readonly name: string;
  /** Archive comment, decoded as text. */
  readonly comment: string;
  /** Entries in archive order. */
  readonly entries: readonly ArjEntryType[];
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: ArjReadOptionsType): Promise<ArjReadType>;
  /** Partial nested reads carry no whole-member CRC claim. Opening authority is retained. */
  member(id: number, options?: ArjMemberOptionsType): ByteSource;
}

/** Combines two optional signals into one that aborts when either aborts. */
function combined(left: AbortSignal | undefined, right: AbortSignal | undefined): AbortSignal | undefined {
  return left && right ? AbortSignal.any([left, right]) : left ?? right;
}

/** Open a physical archive at offset zero. No SFX search, repair, extraction, or source disposal occurs. */
export async function openArj(input: ByteSource, supplied: ArjOpenOptionsType = {}): Promise<ArjArchive> {
  const options = { ...supplied };
  const { size, identity, stability } = input;
  assertInteger(size, "ARJ source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown ARJ source stability.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("ARJ source identity must be a bounded string.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported("ARJ requires stable source evidence.");
  }
  const sourceRead = input.read.bind(input);
  const source: ByteSource = Object.freeze({
    size,
    read(offset: number, length: number, opts: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
      // A foreign ledger may abort synchronously after FormatBudget's first check.
      opts.signal?.throwIfAborted();
      return sourceRead(offset, length, opts);
    },
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  });
  const maximum = {
    entries: options.maxEntries ?? 100000,
    headers: options.maxHeaderBytes ?? 8 * 1024 * 1024,
    one: options.maxEntryHeaderBytes ?? 65535,
    name: options.maxNameBytes ?? 4096,
  };
  for (const [key, value] of Object.entries(maximum)) assertInteger(value, `ARJ maximum ${key}`);
  // Bind foreign methods once while retaining their original object identity for
  // deduplication. Later mutation cannot replace admitted accounting authority.
  const owners = new WeakMap<FormatLedger, FormatLedger>();
  const capture = (owner: FormatLedger | undefined): FormatLedger | undefined => {
    if (!owner) return undefined;
    let saved = owners.get(owner);
    if (!saved) {
      saved = { reserve: owner.reserve.bind(owner), inspect: owner.inspect.bind(owner) };
      owners.set(owner, saved);
    }
    return saved;
  };
  const local = createFormatLedger(options);
  const opening = capture(options.ledger);
  const together = (values: readonly (FormatLedger | undefined)[], signal?: AbortSignal): FormatLedger => {
    const unique = [...new Set(values.filter((value): value is FormatLedger => value !== undefined))];
    return {
      reserve(kind, count) {
        for (const owner of unique) owner.reserve(kind, count);
        signal?.throwIfAborted();
      },
      inspect: () => local.inspect(),
    };
  };
  const budget = new FormatBudget(
    source,
    { ...options, ledger: together([local, opening], options.signal) },
    options.signal,
  );
  let at = 0;
  let inspected = 0;
  const entries: ArjEntryType[] = [];
  const text = (bytes: Uint8Array, role: "name" | "comment"): string => {
    if (bytes.length > maximum.name) throw new FormatError("budget-exceeded", "ARJ encoded field exceeds policy.");
    let value: string;
    if (options.decodeName) value = options.decodeName(bytes.slice(), role);
    else {
      if (bytes.some((byte) => byte > 127)) throw unsupported("ARJ non-ASCII metadata requires an explicit decoder.");
      value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }
    if (typeof value !== "string" || value.includes("\0")) {
      throw new TypeError("ARJ decoder must return a NUL-free string.");
    }
    if (value.length > maximum.name || new TextEncoder().encode(value).length > maximum.name) {
      throw new FormatError("budget-exceeded", "ARJ decoded field exceeds policy.");
    }
    options.signal?.throwIfAborted();
    return value;
  };
  /** Charge metadata before copying any borrowed source scratch into the index parser. */
  const header = async (offset: number, length: number): Promise<Uint8Array> => {
    if (length > maximum.headers - inspected) {
      throw new FormatError("budget-exceeded", "ARJ header allowance exceeded.");
    }
    budget.decoded(length);
    const value = await budget.read(offset, length);
    options.signal?.throwIfAborted();
    const owned = value.slice();
    inspected += length;
    return owned;
  };
  let main = true;
  let archiveName: string | undefined, archiveComment: string | undefined;
  let ended = false;
  while (at < size) {
    options.signal?.throwIfAborted();
    const start = at;
    const prefix = await header(at, 4);
    if (createView(prefix).getUint16(0, true) !== 0xea60) throw invalid("ARJ header signature mismatch.");
    const length = createView(prefix).getUint16(2, true);
    at += 4;
    if (length === 0) {
      if (main) throw invalid("ARJ archive lacks a main header.");
      if (at !== size) throw unsupported("ARJ trailing data is outside the single-volume profile.");
      ended = true;
      break;
    }
    if (!main && entries.length >= maximum.entries) {
      throw new FormatError("budget-exceeded", "ARJ member count exceeded.");
    }
    if (length > maximum.one) throw new FormatError("budget-exceeded", "ARJ basic header exceeds policy.");
    if (length < 32) throw invalid("ARJ basic header cannot hold fixed fields and two terminators.");
    const body = await header(at, length);
    const expected = createView(await header(at + length, 4)).getUint32(0, true);
    if (((crc32(body) ^ 0xffffffff) >>> 0) !== expected) {
      throw new FormatError("checksum-mismatch", "ARJ basic header CRC32 mismatch.");
    }
    const fields = createView(body);
    const fixed = body[0]!;
    if (main ? fixed !== 30 && fixed !== 34 : fixed !== 30 && fixed !== 46) {
      throw unsupported("Unknown ARJ fixed header layout.");
    }
    if (fixed > length - 2) throw invalid("ARJ fixed header exceeds its basic body.");
    const flags = body[4]!, method = body[5]!, type = body[6]!;
    if (body[2]! > 11) throw unsupported("ARJ minimum decoder revision is newer than the implemented profile.");
    if (main) {
      if (type !== 2) throw invalid("ARJ first record is not a main header.");
      if (
        method !== 0 || flags & ~0x10 || body[28] !== 0 || body[29] !== 0 || fields.getUint32(20, true) !== 0 ||
        fields.getUint16(26, true) !== 0
      ) {
        throw unsupported(
          "ARJ encrypted, secure, volume, recovery, chapter, or dual-name main headers are unsupported.",
        );
      }
      if (fixed === 34 && (fields.getUint32(30, true) !== 0)) {
        throw unsupported("ARJ recovery or stub main fields are unsupported.");
      }
    } else {
      if (flags & ~0x12 || body[28] !== 0 || body[29] !== 0) {
        throw unsupported("ARJ encrypted, continued, chapter, backup, or dual-name members are unsupported.");
      }
      if (type !== 0 && type !== 1 && type !== 3) {
        throw unsupported("ARJ labels, chapters and special entries are unsupported.");
      }
      if (method > 4) throw unsupported("Unknown ARJ compression method envelope.");
      if (fixed === 46 && (fields.getUint32(30, true) !== 0 || fields.getUint32(42, true) !== 0)) {
        throw unsupported("ARJ resumed members or unknown revision-9 fields are unsupported.");
      }
    }
    const nameEnd = body.indexOf(0, fixed);
    const commentEnd = nameEnd < 0 ? -1 : body.indexOf(0, nameEnd + 1);
    if (nameEnd < 0 || commentEnd !== length - 1) {
      throw invalid("ARJ name/comment termination or basic header tail is invalid.");
    }
    if (nameEnd - fixed > maximum.name || commentEnd - nameEnd - 1 > maximum.name) {
      throw new FormatError("budget-exceeded", "ARJ encoded field exceeds policy.");
    }
    const rawName = body.slice(fixed, nameEnd), rawComment = body.slice(nameEnd + 1, commentEnd);
    // The entire basic header is owned before either foreign decoder can reenter.
    const name = text(rawName, "name"), comment = text(rawComment, "comment");
    if (main) {
      archiveName = name;
      archiveComment = comment;
    }
    at += length + 4;
    const extension = createView(await header(at, 2)).getUint16(0, true);
    at += 2;
    if (extension !== 0) {
      throw unsupported("ARJ nonzero structural extensions require a separately implemented grammar.");
    }
    if (!main) {
      const storedSize = fields.getUint32(12, true), original = fields.getUint32(16, true);
      if (storedSize > size - at) throw invalid("ARJ member extent exceeds the source.");
      if (method === 0 && storedSize !== original) throw invalid("ARJ STORED sizes differ.");
      if (type === 3 && (storedSize !== 0 || original !== 0 || method !== 0)) {
        throw invalid("ARJ directory contains payload or compression.");
      }
      if (name.length === 0) throw invalid("ARJ member name is empty.");
      entries.push(Object.freeze({
        id: entries.length,
        name,
        comment,
        get rawName() {
          return rawName.slice();
        },
        get rawComment() {
          return rawComment.slice();
        },
        kind: type === 3 ? "directory" : "file",
        method,
        readable: method === 0 && type !== 3,
        headerOffset: start,
        headerSize: at - start,
        offset: at,
        size: original,
        storedSize,
        crc32: fields.getUint32(20, true),
        headerIntegrity: "crc32-verified",
        host: body[3]!,
        version: body[1]!,
        minimumVersion: body[2]!,
        mode: fields.getUint16(26, true),
        modified: fields.getUint32(8, true),
        flags,
        ...(fixed === 46 ? { accessed: fields.getUint32(34, true), created: fields.getUint32(38, true) } : {}),
      }));
      at += storedSize;
    }
    main = false;
  }
  if (!ended || archiveName === undefined || archiveComment === undefined) {
    throw invalid("ARJ archive lacks its main or zero-size end header.");
  }
  const entryOf = (id: number): ArjEntryType => {
    assertInteger(id, "ARJ entry ID");
    const entry = entries[id];
    if (!entry) throw new RangeError("Unknown ARJ member ID.");
    if (!entry.readable) throw unsupported("Only ordinary STORED ARJ members can be read.");
    return entry;
  };
  const read = async (id: number, suppliedRead: ArjReadOptionsType = {}): Promise<ArjReadType> => {
    const opts = { ...suppliedRead };
    const extraOwner = capture(opts.ledger);
    const entry = entryOf(id), offset = opts.offset ?? 0, length = opts.length ?? entry.size - offset;
    assertInteger(offset, "ARJ selected offset");
    assertInteger(length, "ARJ selected length");
    if (offset > entry.size || length > entry.size - offset) throw new RangeError("ARJ selection exceeds member.");
    const signal = combined(options.signal, opts.signal);
    signal?.throwIfAborted();
    const target = together([local, opening, extraOwner], signal);
    const verify = opts.verify !== false || (offset === 0 && length === entry.size);
    const total = verify ? entry.size : length;
    const requests = total ? verify ? Math.ceil(total / 65536) : 1 : 0;
    let sourceCredit = total, requestCredit = requests;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        if (kind === "sourceBytes" && count <= sourceCredit) sourceCredit -= count;
        else if (kind === "requests" && count <= requestCredit) requestCredit -= count;
        else target.reserve(kind, count);
        signal?.throwIfAborted();
      },
      inspect: () => target.inspect(),
    };
    const work = new FormatBudget(source, { ...opts, ledger }, signal);
    if (total > work.limits.maxSourceBytes || requests > work.limits.maxRequests) {
      throw new FormatError("budget-exceeded", "ARJ selected physical work exceeds policy.");
    }
    work.decoded(total);
    work.output(length);
    target.reserve("sourceBytes", total);
    target.reserve("requests", requests);
    signal?.throwIfAborted();
    const bytes = new Uint8Array(length);
    let state = 0xffffffff;
    if (verify) {
      for (let position = 0; position < entry.size;) {
        const chunk = await work.read(entry.offset + position, Math.min(65536, entry.size - position));
        state = crc32(chunk, state);
        const from = Math.max(offset, position), end = Math.min(offset + length, position + chunk.length);
        if (end > from) bytes.set(chunk.subarray(from - position, end - position), from - offset);
        position += chunk.length;
      }
      if (((state ^ 0xffffffff) >>> 0) !== entry.crc32) {
        throw new FormatError("checksum-mismatch", "ARJ member CRC32 mismatch.");
      }
    } else if (length) bytes.set(await work.read(entry.offset + offset, length));
    signal?.throwIfAborted();
    return { bytes, integrity: verify ? "crc32-verified" : "pending", work: work.inspect() };
  };
  options.signal?.throwIfAborted();
  return Object.freeze({
    name: archiveName,
    comment: archiveComment,
    entries: Object.freeze(entries),
    work: budget.inspect(),
    read,
    member(id: number, suppliedMember: ArjMemberOptionsType = {}): ByteSource {
      const opts = { ...suppliedMember };
      const extraOwner = capture(opts.ledger);
      const entry = entryOf(id), signal = combined(options.signal, opts.signal);
      signal?.throwIfAborted();
      const ledger = together([createFormatLedger(opts), extraOwner === opening ? undefined : extraOwner], signal);
      return Object.freeze({
        size: entry.size,
        ...(identity === undefined
          ? {}
          : { identity: JSON.stringify(["opfs/arj", identity, entry.headerOffset, entry.offset, entry.size]) }),
        ...(stability === undefined ? {} : { stability }),
        async read(offset: number, length: number, extra: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
          const active = combined(signal, extra.signal);
          return (await read(id, {
            ...opts,
            ledger,
            offset,
            length,
            verify: false,
            ...(active === undefined ? {} : { signal: active }),
          })).bytes;
        },
      });
    },
  });
}
