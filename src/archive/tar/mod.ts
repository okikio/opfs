import type { ByteSource } from "../../source.ts";
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import { padding } from "./block.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** One TAR entry. Names and links are metadata, never automatically host paths. */
export interface TarEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** Entry path, after PAX and GNU long names. */
  readonly name: string;
  /** Size of the entry data in bytes. For a sparse file, the logical size. */
  readonly size: number;
  /** Entry type. */
  readonly kind: "file" | "directory" | "symbolic-link" | "hard-link";
  /** Link target for a symbolic or hard link, else empty. */
  readonly link: string;
  /** Present only for indexed GNU PAX sparse 1.0. `size` remains the logical size. */
  readonly sparse?: TarSparseType;
}

/** Physical payload layout. Stored offsets are relative to the bytes after the padded map. */
export interface TarSparseType {
  /** Sparse format of the entry. */
  readonly profile: "gnu-pax-1.0";
  /** TAR payload bytes, including the padded map and physically recorded file data. */
  readonly storedSize: number;
  /** Size of the sparse map in bytes. */
  readonly mapBytes: number;
  /** Data extents: each logical range and its offset in the stored data. */
  readonly extents: readonly { readonly offset: number; readonly length: number; readonly storedOffset: number }[];
}

/** Header scanning is sequential; a random-access source can skip padded payload extents.
 * Opening byte/request limits also bound aggregate work across subsequent indexed reads. */
export interface TarOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Total nonzero headers, including extensions. Default 100,000. */
  readonly maxEntries?: number;
  /** Cumulative extension payload bytes; bounds persistent and pending metadata too. Default 1 MiB. */
  readonly maxMetadataBytes?: number;
  /** Aggregate sparse extent records, including zero-length records. Default 100,000. Indexed only. */
  readonly maxSparseExtents?: number;
  /** Aggregate logical bytes declared by sparse members. Default 64 MiB. Indexed only. */
  readonly maxSparseBytes?: number;
  /** Explicitly accepts mutation risk for a source without declared snapshot stability. */
  readonly allowUnverifiedSource?: boolean;
}

/**
 * Options for reading one TAR member: an optional byte range of its data, limits and a signal. TAR has no content
 * checksum, so a read cannot detect changed file bytes.
 */
export interface TarReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
}

/** TAR has header checksums, not content checksums or authentication. */
export interface TarReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Only the header checksum was checked. TAR has no checksum for data. */
  readonly integrity: "header-checksum-only";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** The source remains borrowed; opening eagerly retains only bounded entry metadata. */
export interface TarArchive {
  /** Entries in the order of the file. */
  readonly entries: readonly TarEntryType[];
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
  read(id: number, options?: TarReadOptionsType): Promise<TarReadType>;
}

/**
 * Indexes an uncompressed TAR file: ustar, PAX and GNU long names, and GNU PAX sparse 1.0 files.
 *
 * TAR has no central directory, so opening walks the headers from the start and skips each member's data. A member
 * is read only when you call `read`. Links are reported, never followed, and no path is written anywhere. TAR headers
 * carry only a header checksum, so a read reports `integrity: "header-checksum-only"`: the data itself is not
 * verified. For a compressed `.tar.gz`, decompress first or use the one-pass `scanCompressedTar`.
 *
 * The source must declare its stability, or you must set `allowUnverifiedSource`, because the index keeps byte
 * offsets. The format work limits bound the work of opening and of every later read; a passed limit throws
 * `FormatError` with code `budget-exceeded`.
 *
 * @example
 * ```ts
 * import { openTar } from "@okikio/opfs/archive/tar";
 * import { createBlobSource } from "@okikio/opfs/source";
 *
 * const tar = await openTar(createBlobSource(file));
 * for (const entry of tar.entries) console.log(entry.name, entry.size);
 * ```
 */
export async function openTar(input: ByteSource, supplied: TarOpenOptionsType = {}): Promise<TarArchive> {
  const options = { ...supplied };
  const { size, identity, stability } = input;
  assertInteger(size, "TAR source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown TAR source stability.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("TAR identity must be a bounded string.");
  }
  if (!stability && !options.allowUnverifiedSource) {
    throw unsupported("TAR index reads require declared source stability or explicit unverified-source acceptance.");
  }
  const source: ByteSource = {
    size,
    read: input.read.bind(input),
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  };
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
  const parser = new TarHeaders(options, true);
  const entries: TarEntryType[] = [];
  const offsets: number[] = [];
  let offset = 0;
  while (true) {
    const entry = await parser.next(async (length) => {
      const bytes = await budget.read(offset, length);
      offset += length;
      return bytes;
    }, (length) => budget.decoded(length));
    if (!entry) break;
    const storedSize = entry.sparse?.storedSize ?? entry.size;
    const paddedSize = padding(storedSize) + storedSize - (entry.sparse?.mapBytes ?? 0);
    if (!Number.isSafeInteger(paddedSize) || paddedSize > source.size - offset) {
      throw invalid("TAR member exceeds source extent.");
    }
    entries.push(entry);
    offsets.push(offset);
    offset += paddedSize;
  }
  options.signal?.throwIfAborted();
  return Object.freeze({
    entries: Object.freeze(entries),
    work: budget.inspect(),
    source: Object.freeze({
      ...(identity === undefined ? {} : { identity }),
      stability: stability ?? "unverified",
    }),
    async read(id: number, supplied: TarReadOptionsType = {}): Promise<TarReadType> {
      const readOptions = { ...supplied };
      assertInteger(id, "Entry ID");
      const entry = entries[id];
      if (!entry) throw new RangeError("TAR entry ID does not exist.");
      if (entry.kind !== "file") {
        throw unsupported("Only regular TAR member payloads can be read; links are never followed.");
      }
      const start = readOptions.offset ?? 0;
      const length = readOptions.length ?? entry.size - start;
      assertInteger(start, "Member offset");
      assertInteger(length, "Member length");
      if (start > entry.size || length > entry.size - start) {
        throw new RangeError("Requested range exceeds TAR member.");
      }
      const signal = options.signal && readOptions.signal
        ? AbortSignal.any([options.signal, readOptions.signal])
        : options.signal ?? readOptions.signal;
      signal?.throwIfAborted();
      const additional = readOptions.ledger;
      const target: FormatLedger = {
        reserve(kind, count) {
          lifetime.reserve(kind, count);
          if (additional && additional !== opening) additional.reserve(kind, count);
        },
        inspect: () => lifetime.inspect(),
      };
      const extents = entry.sparse?.extents ?? [{ offset: 0, length: entry.size, storedOffset: 0 }];
      let sourceBytes = 0;
      let requests = 0;
      for (const extent of extents) {
        const selected = Math.min(start + length, extent.offset + extent.length) - Math.max(start, extent.offset);
        if (selected > 0) {
          sourceBytes += selected;
          requests++;
        }
      }
      // Fully known physical costs are admitted before the selected buffer. Read
      // credits record actual work without charging the same aggregate owner twice.
      let sourceCredit = sourceBytes;
      let requestCredit = requests;
      const ledger: FormatLedger = {
        reserve(kind, count) {
          if (kind === "sourceBytes" && count <= sourceCredit) sourceCredit -= count;
          else if (kind === "requests" && count <= requestCredit) requestCredit -= count;
          else target.reserve(kind, count);
        },
        inspect: () => target.inspect(),
      };
      const readBudget = new FormatBudget(source, { ...readOptions, ledger }, signal);
      if (sourceBytes > readBudget.limits.maxSourceBytes || requests > readBudget.limits.maxRequests) {
        throw new FormatError("budget-exceeded", "TAR selected physical work exceeds policy.");
      }
      readBudget.output(length);
      readBudget.decoded(length);
      target.reserve("sourceBytes", sourceBytes);
      target.reserve("requests", requests);
      signal?.throwIfAborted();
      const bytes = new Uint8Array(length);
      for (const extent of extents) {
        const from = Math.max(start, extent.offset);
        const to = Math.min(start + length, extent.offset + extent.length);
        if (to > from) {
          bytes.set(
            await readBudget.read(offsets[id]! + extent.storedOffset + (from - extent.offset), to - from),
            from - start,
          );
        }
      }
      signal?.throwIfAborted();
      return { bytes, integrity: "header-checksum-only", work: readBudget.inspect() };
    },
  });
}

/**
 * Reads TAR headers one at a time and keeps the framing state between them.
 *
 * The indexed reader (`openTar`) and the one-shot stream reader both use this class, so they check headers the same
 * way. It joins PAX (`x`, `g`) and GNU long-name (`L`, `K`) records to the member that follows them, checks each header
 * checksum, and stops at the two zero blocks that end the archive. It is not a filesystem view: it returns members in
 * archive order and does not merge repeated paths.
 *
 * Limits and their defaults:
 *
 * - `maxEntries`: 100,000 headers.
 * - `maxMetadataBytes`: 1 MiB of PAX and long-name data.
 * - `maxSparseExtents`: 100,000.
 * - `maxSparseBytes`: 64 MiB.
 *
 * A limit that is passed gives `FormatError("budget-exceeded")`. A bad checksum gives `"checksum-mismatch"`. A header
 * that is not POSIX ustar or GNU gives an `unsupported` error.
 *
 * Sparse members are rebuilt only when `sparse` is `true`. Without that opt-in, a one-shot reader could return the
 * short physical payload as if it were the whole file.
 *
 * @internal
 */
export class TarHeaders {
  readonly #maximum: number;
  readonly #metadataMaximum: number;
  readonly #sparse: boolean;
  readonly #extentMaximum: number;
  readonly #logicalMaximum: number;
  #extents = 0;
  #logical = 0;
  #headers = 0;
  #entries = 0;
  #metadata = 0;
  #global = new Map<string, string>();
  #local = new Map<string, string>();
  #pending = false;

  constructor(
    options: Pick<TarOpenOptionsType, "maxEntries" | "maxMetadataBytes" | "maxSparseExtents" | "maxSparseBytes"> = {},
    sparse = false,
  ) {
    this.#maximum = options.maxEntries ?? 100_000;
    this.#metadataMaximum = options.maxMetadataBytes ?? 1024 * 1024;
    // One-shot consumers must opt into actual sparse reconstruction, not merely
    // accept metadata and accidentally expose the condensed physical payload.
    this.#sparse = sparse;
    this.#extentMaximum = options.maxSparseExtents ?? 100000;
    this.#logicalMaximum = options.maxSparseBytes ?? 64 * 1024 * 1024;
    assertInteger(this.#maximum, "Header limit");
    assertInteger(this.#metadataMaximum, "Metadata byte limit");
    assertInteger(this.#extentMaximum, "Sparse extent limit");
    assertInteger(this.#logicalMaximum, "Sparse logical byte limit");
  }

  /**
   * Reads the next member header and any extension records before it.
   *
   * `read` is a forward-only cursor. The caller must read the returned member's payload and its padding before the
   * next call.
   *
   * @param read Reads exactly `length` bytes from the current position.
   * @param decoded Charges `length` decoded metadata bytes to the caller's budget.
   * @returns The next member, or `null` at the end marker.
   */
  async next(
    read: (length: number) => Promise<Uint8Array>,
    decoded: (length: number) => void,
  ): Promise<TarEntryType | null> {
    while (true) {
      const header = await read(512);
      if (header.every((byte) => byte === 0)) {
        const second = await read(512);
        if (second.some((byte) => byte !== 0)) throw invalid("TAR end marker requires two zero blocks.");
        if (this.#pending) throw invalid("TAR extension has no following member.");
        return null;
      }
      if (this.#headers++ >= this.#maximum) throw new FormatError("budget-exceeded", "TAR header limit exceeded.");
      let checksum = 0;
      for (let index = 0; index < 512; index++) checksum += index >= 148 && index < 156 ? 32 : header[index]!;
      if (octal(header.subarray(148, 156)) !== checksum) {
        throw new FormatError("checksum-mismatch", "TAR header checksum failed.");
      }
      const magic = header.subarray(257, 265);
      const posix = magic.every((byte, index) => byte === [117, 115, 116, 97, 114, 0, 48, 48][index]);
      const gnu = magic.every((byte, index) => byte === [117, 115, 116, 97, 114, 32, 32, 0][index]);
      if (!posix && !gnu) throw unsupported("Only POSIX ustar/PAX and GNU TAR headers are supported.");
      const type = header[156];
      if (type === 120 || type === 103 || type === 76 || type === 75) {
        const rawSize = octal(header.subarray(124, 136));
        if (rawSize > this.#metadataMaximum - this.#metadata) {
          throw new FormatError("budget-exceeded", "TAR metadata byte limit exceeded.");
        }
        this.#metadata += rawSize;
        decoded(rawSize);
        const payload = await read(rawSize);
        await read(padding(rawSize));
        if (type === 120 || type === 103) {
          const values = pax(payload, this.#sparse && type === 120);
          const target = type === 103 ? this.#global : this.#local;
          for (const [key, value] of values) {
            if (type === 103 && value === "") target.delete(key);
            else target.set(key, value);
          }
          if (type === 120) this.#pending = true;
        } else {
          if (payload.length === 0 || payload[payload.length - 1] !== 0) {
            throw invalid("GNU long metadata must end in NUL.");
          }
          const value = decodeField(payload.subarray(0, -1));
          if (payload.subarray(0, -1).includes(0)) throw invalid("GNU long metadata contains an embedded NUL.");
          this.#local.set(type === 76 ? "path" : "linkpath", value);
          this.#pending = true;
        }
        continue;
      }
      const kind = type === 0 || type === 48
        ? "file"
        : type === 53
        ? "directory"
        : type === 50
        ? "symbolic-link"
        : type === 49
        ? "hard-link"
        : undefined;
      if (!kind) throw unsupported("TAR sparse, device, FIFO, and other special members are unsupported.");
      const values = new Map(this.#global);
      for (const [key, value] of this.#local) {
        if (value === "") values.delete(key);
        else values.set(key, value);
      }
      this.#local.clear();
      this.#pending = false;
      const charset = values.get("hdrcharset");
      if (charset && charset !== "ISO-IR 10646 2000 UTF-8") throw unsupported("Non-UTF-8 PAX metadata is unsupported.");
      let name = values.get("path");
      if (name === undefined) {
        const prefix = posix ? decodeField(header.subarray(345, 500)) : "";
        const suffix = decodeField(header.subarray(0, 100));
        name = prefix ? `${prefix}/${suffix}` : suffix;
      }
      const link = values.get("linkpath") ?? decodeField(header.subarray(157, 257));
      const sizeText = values.get("size");
      if (sizeText !== undefined && !/^[0-9]+$/.test(sizeText)) {
        throw invalid("PAX size is not an unsigned decimal integer.");
      }
      const size = sizeText === undefined ? octal(header.subarray(124, 136)) : Number(sizeText);
      if (!Number.isSafeInteger(size)) throw unsupported("PAX size exceeds exact JavaScript integers.");
      if (kind !== "file" && size !== 0) {
        throw unsupported("Non-file TAR payloads, including linkdata, are unsupported.");
      }
      if (!name || name.includes("\0") || link.includes("\0")) {
        throw invalid("TAR member metadata contains an empty name or NUL.");
      }
      const sparseKeys = [...values.keys()].filter((key) => key.startsWith("GNU.sparse."));
      if (sparseKeys.length) {
        if (
          kind !== "file" || values.get("GNU.sparse.major") !== "1" || values.get("GNU.sparse.minor") !== "0" ||
          sparseKeys.length !== 4 || !values.has("GNU.sparse.name") || !values.has("GNU.sparse.realsize")
        ) {
          throw unsupported("Only indexed GNU PAX sparse 1.0 regular files are supported.");
        }
        const sparseName = values.get("GNU.sparse.name")!;
        if (!sparseName || sparseName.includes("\0")) throw invalid("GNU sparse name is empty or contains NUL.");
        const logical = decimal(values.get("GNU.sparse.realsize")!);
        if (logical > this.#logicalMaximum - this.#logical) {
          throw new FormatError("budget-exceeded", "Sparse logical bytes exceed policy.");
        }
        this.#logical += logical;
        const sparse = await this.#map(read, decoded, size, logical);
        return Object.freeze({ id: this.#entries++, name: sparseName, size: logical, kind, link, sparse });
      }
      return Object.freeze({ id: this.#entries++, name, size, kind, link });
    }
  }

  /** Consume only the sparse map's padded metadata blocks. File data follows
   * them, so the indexed caller can skip it using the declared physical size. */
  async #map(
    read: (length: number) => Promise<Uint8Array>,
    decoded: (length: number) => void,
    storedSize: number,
    logicalSize: number,
  ): Promise<TarSparseType> {
    const extents: { readonly offset: number; readonly length: number; readonly storedOffset: number }[] = [];
    let count: number | undefined;
    let offset: number | undefined;
    let line = "";
    let mapBytes = 0;
    let recorded = 0;
    let previousEnd = 0;
    while (true) {
      if (512 > storedSize - mapBytes) throw invalid("GNU sparse map exceeds its declared physical payload.");
      if (512 > this.#metadataMaximum - this.#metadata) {
        throw new FormatError("budget-exceeded", "Sparse map metadata exceeds policy.");
      }
      this.#metadata += 512;
      decoded(512);
      const block = await read(512);
      mapBytes += 512;
      for (let at = 0; at < block.length; at++) {
        const byte = block[at]!;
        if (byte !== 10) {
          if (byte < 48 || byte > 57 || line.length === 20) {
            throw invalid("GNU sparse map number is invalid or too long.");
          }
          line += String.fromCharCode(byte);
          continue;
        }
        const number = decimal(line);
        line = "";
        if (count === undefined) {
          count = number;
          if (count > this.#extentMaximum - this.#extents) {
            throw new FormatError("budget-exceeded", "Sparse extent count exceeds policy.");
          }
          this.#extents += count;
        } else if (offset === undefined) offset = number;
        else {
          if (
            offset < previousEnd || offset > logicalSize || number > logicalSize - offset ||
            number > storedSize - recorded
          ) {
            throw invalid("GNU sparse map overlaps or exceeds logical/physical bounds.");
          }
          decoded(24);
          extents.push(Object.freeze({ offset, length: number, storedOffset: recorded }));
          previousEnd = offset + number;
          recorded += number;
          offset = undefined;
        }
        if (count !== undefined && extents.length === count) {
          if (block.subarray(at + 1).some((value) => value !== 0)) throw invalid("GNU sparse map padding is not zero.");
          if (recorded !== storedSize - mapBytes) {
            throw invalid("GNU sparse recorded sizes differ from the physical payload.");
          }
          return Object.freeze({ profile: "gnu-pax-1.0", storedSize, mapBytes, extents: Object.freeze(extents) });
        }
      }
    }
  }
}

/** Length prefixes count UTF-8 octets, not JavaScript characters. Unknown attributes are not filesystem authority. */
function pax(bytes: Uint8Array, sparse: boolean): Map<string, string> {
  const values = new Map<string, string>();
  let offset = 0;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space < 0 || space - offset > 16) throw invalid("PAX record length is missing or too large.");
    const digits = decodeField(bytes.subarray(offset, space));
    if (!/^[1-9][0-9]*$/.test(digits)) throw invalid("PAX record length is invalid.");
    const length = Number(digits);
    if (!Number.isSafeInteger(length) || length > bytes.length - offset || length < space - offset + 4) {
      throw invalid("PAX record exceeds its payload.");
    }
    const end = offset + length;
    if (bytes[end - 1] !== 10) throw invalid("PAX record must end in newline.");
    const equal = bytes.indexOf(61, space + 1);
    if (equal <= space + 1 || equal >= end - 1) throw invalid("PAX record requires a key and equals sign.");
    const key = utf8(bytes.subarray(space + 1, equal));
    const value = utf8(bytes.subarray(equal + 1, end - 1));
    if (key.includes("\0") || value.includes("\0")) throw invalid("PAX metadata contains NUL.");
    if (
      /sparse/i.test(key) &&
        (!sparse ||
          !["GNU.sparse.major", "GNU.sparse.minor", "GNU.sparse.name", "GNU.sparse.realsize"].includes(key)) ||
      key === "SCHILY.filetype" || key === "SCHILY.realsize"
    ) {
      throw unsupported("Sparse and special-file PAX profiles are unsupported.");
    }
    if (key.startsWith("GNU.sparse.") && values.has(key)) throw invalid("Duplicate GNU sparse PAX key.");
    if (key.startsWith("GNU.sparse.") && !value) throw invalid("GNU sparse PAX value is empty.");
    values.set(key, value);
    offset = end;
  }
  return values;
}

/** Decimal fields have no signs, whitespace or rounded Number conversions. */
function decimal(text: string): number {
  if (!/^[0-9]+$/.test(text) || text.length > 20) throw invalid("GNU sparse decimal field is invalid.");
  const value = BigInt(text);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw unsupported("GNU sparse integer exceeds exact JavaScript indexing.");
  }
  return Number(value);
}

/** Decodes bytes as UTF-8 and fails on invalid sequences. */
function utf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw unsupported("Non-UTF-8 TAR metadata is unsupported.");
  }
}

/** NUL-terminated metadata is decoded without normalizing or projecting path components. */
function decodeField(bytes: Uint8Array): string {
  const end = bytes.indexOf(0);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(end < 0 ? bytes : bytes.subarray(0, end));
  } catch {
    throw unsupported("Non-UTF-8 ustar names require a separately supported encoding profile.");
  }
}

/** Base-256 numeric extensions are not silently interpreted as POSIX octal. */
function octal(bytes: Uint8Array): number {
  if (bytes[0]! & 128) throw unsupported("Base-256 TAR numeric fields are unsupported.");
  const raw = decodeField(bytes).trim();
  if (!/^[0-7]+$/.test(raw)) throw invalid("TAR numeric field is not octal.");
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value)) throw unsupported("TAR size exceeds exact JavaScript integers.");
  return value;
}
