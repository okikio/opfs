/** Bounded LHA header levels 0–2 with stored-member ranges and explicit CRC scopes. @module */
import type { ByteSource } from "../../source.ts";
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { LhaArchive, LhaEntryType, LhaOpenOptionsType } from "./types.ts";
import { crc16, together, view } from "./parse.ts";
import { Archive } from "./archive.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Index one archive at offset zero; no executable-stub search, extraction, repair or source disposal occurs. */
export async function openLha(input: ByteSource, supplied: LhaOpenOptionsType = {}): Promise<LhaArchive> {
  const options = { ...supplied };
  const { size, identity, stability } = input;
  assertInteger(size, "LHA source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown LHA source stability.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("LHA source identity must be a bounded string.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported("LHA requires stable source evidence.");
  }
  const source: ByteSource = Object.freeze({
    size,
    read: input.read.bind(input),
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  });
  const maximum = {
    entries: options.maxEntries ?? 100000,
    headers: options.maxHeaderBytes ?? 8 * 1024 * 1024,
    one: options.maxEntryHeaderBytes ?? 65536,
    extensions: options.maxExtensions ?? 1024,
    name: options.maxNameBytes ?? 4096,
  };
  for (const [key, value] of Object.entries(maximum)) assertInteger(value, `LHA maximum ${key}`);
  const local = createFormatLedger(options);
  const lifetime = together([local, options.ledger]);
  const budget = new FormatBudget(source, { ...options, ledger: lifetime }, options.signal);
  const entries: LhaEntryType[] = [];
  let at = 0;
  let headers = 0;
  let ended = false;
  /** Copies borrowed scratch before another source call or a foreign name callback can reuse it. */
  const headerRead = async (offset: number, length: number, current: number): Promise<Uint8Array> => {
    if (length > maximum.headers - headers || length > maximum.one - current) {
      throw new FormatError("budget-exceeded", "LHA serialized header admission exceeded.");
    }
    budget.decoded(length);
    const bytes = (await budget.read(offset, length)).slice();
    headers += length;
    return bytes;
  };
  while (at < size) {
    options.signal?.throwIfAborted();
    // A single zero at EOF is the supported trailer. A low zero length byte in
    // a level-2 header is not confused with it because that record has more bytes.
    if (size - at === 1) {
      const trailer = await budget.read(at, 1);
      budget.decoded(1);
      if (trailer[0] !== 0) throw invalid("LHA requires a single zero-byte terminator.");
      ended = true;
      break;
    }
    if (entries.length >= maximum.entries) throw new FormatError("budget-exceeded", "LHA entry limit exceeded.");
    if (size - at < 22) throw invalid("LHA member header or trailer is truncated.");
    const prefix = await headerRead(at, 22, 0);
    const level = prefix[20]!;
    if (level !== 0 && level !== 1 && level !== 2) {
      throw unsupported("Only LHA header levels 0, 1 and 2 are supported.");
    }
    const length = level === 2 ? view(prefix).getUint16(0, true) : prefix[0]! + 2;
    const minimum = level === 2 ? 26 : level === 1 ? 27 : 24;
    if (length < minimum) throw invalid("LHA base header is too short.");
    const remainder = await headerRead(at + 22, length - 22, 22);
    const pieces = [prefix, remainder];
    let fullSize = length;
    const base = new Uint8Array(length);
    base.set(prefix);
    base.set(remainder, 22);
    const fields = view(base);
    if (level !== 2) {
      let sum = 0;
      for (let index = 2; index < length; index++) sum = (sum + base[index]!) & 255;
      if (sum !== base[1]) throw new FormatError("checksum-mismatch", "LHA base header byte sum mismatch.");
    }
    const method = String.fromCharCode(...base.subarray(2, 7));
    if (!/^-(?:lh[0-7d]|lz[45s])-$/.test(method)) throw unsupported("Unknown LHA method envelope.");
    let storedSize = fields.getUint32(7, true);
    const originalSize = fields.getUint32(11, true);
    let name: Uint8Array = new Uint8Array();
    let directory: Uint8Array = new Uint8Array();
    let crc: number;
    let os: number | undefined;
    let mode: number | undefined;
    let chain: number;
    if (level === 2) {
      crc = fields.getUint16(21, true);
      os = base[23]!;
      chain = 24;
    } else {
      const nameLength = base[21]!;
      if (nameLength > length - minimum) throw invalid("LHA filename exceeds the base header.");
      name = base.slice(22, 22 + nameLength);
      crc = fields.getUint16(22 + nameLength, true);
      if (level === 1) os = base[24 + nameLength]!;
      // This profile understands only the conventional 12-byte Unix level-0
      // suffix. Other tails might change kind/encoding and are not discarded.
      if (level === 0 && length !== 24 + nameLength) {
        const tail = base.subarray(24 + nameLength);
        if (tail.length !== 12 || tail[0] !== 85 || tail[1] !== 0) {
          throw unsupported("Unknown LHA level-0 extended area.");
        }
        os = 85;
        mode = view(tail).getUint16(6, true);
      }
      chain = length - 2;
    }
    if (level === 1) {
      let next = fields.getUint16(chain, true);
      let count = 0;
      while (next !== 0) {
        if (++count > maximum.extensions) throw new FormatError("budget-exceeded", "LHA extension count exceeded.");
        if (next < 3 || next > storedSize) throw invalid("LHA level-1 extension skip size underflows.");
        const extension = await headerRead(at + fullSize, next, fullSize);
        pieces.push(extension);
        fullSize += next;
        storedSize -= next;
        next = view(extension).getUint16(next - 2, true);
      }
    }
    const header = new Uint8Array(fullSize);
    let joined = 0;
    for (const piece of pieces) {
      header.set(piece, joined);
      joined += piece.length;
    }
    const raw = view(header);
    const seen = new Set<number>();
    const extensions: number[] = [];
    let common: number | undefined;
    let commonOffset = -1;
    if (level !== 0) {
      let cursor = chain;
      let count = 0;
      while (true) {
        if (cursor > fullSize - 2) throw invalid("LHA extension chain lacks a terminator.");
        const countBytes = raw.getUint16(cursor, true);
        if (countBytes === 0) {
          if (cursor + 2 !== fullSize) throw invalid("LHA extension header has uninterpreted trailing bytes.");
          break;
        }
        if (++count > maximum.extensions) throw new FormatError("budget-exceeded", "LHA extension count exceeded.");
        if (countBytes < 3 || countBytes > fullSize - cursor - 2) throw invalid("LHA extension extent is invalid.");
        const type = header[cursor + 2]!;
        if (seen.has(type)) throw unsupported("Duplicate LHA extension types are outside this profile.");
        seen.add(type);
        extensions.push(type);
        const payload = header.subarray(cursor + 3, cursor + countBytes);
        if (type === 0) {
          if (payload.length < 2) throw invalid("LHA common CRC field is truncated.");
          common = view(payload).getUint16(0, true);
          commonOffset = cursor + 3;
        } else if (type === 1) name = payload.slice();
        else if (type === 2) directory = payload.slice();
        else if (type === 0x50) {
          if (payload.length !== 2) throw invalid("LHA Unix mode must contain two bytes.");
          mode = view(payload).getUint16(0, true);
        } else if (![0x3f, 0x41, 0x51, 0x52, 0x53, 0x54].includes(type)) {
          throw unsupported("LHA structural or unknown extension is outside this profile.");
        }
        cursor += countBytes;
      }
    }
    if (level === 2 && common === undefined) {
      throw unsupported("This LHA level-2 profile requires a common header CRC.");
    }
    if (common !== undefined && crc16(header, 0, commonOffset) !== common) {
      throw new FormatError("checksum-mismatch", "LHA common header CRC16 mismatch.");
    }
    if (name.length + directory.length > maximum.name) {
      throw new FormatError("budget-exceeded", "LHA raw name limit exceeded.");
    }
    if (name.length === 0 && method !== "-lhd-") throw invalid("LHA file name is missing.");
    /** Decode from a separate owned copy, so callback mutation cannot change retained wire evidence. */
    const decode = (bytes: Uint8Array, role: "name" | "directory"): string => {
      if (bytes.some((byte) => byte === 0)) throw invalid("LHA name contains a NUL byte.");
      let result: string;
      if (options.decodeName) result = options.decodeName(bytes.slice(), role);
      else {
        if (bytes.some((byte) => byte > 127 && !(role === "directory" && byte === 255))) {
          throw unsupported("Non-ASCII LHA names require an explicit decoder.");
        }
        result = String.fromCharCode(...bytes.map((byte) => role === "directory" && byte === 255 ? 47 : byte));
      }
      if (typeof result !== "string") throw new TypeError("LHA name decoder must return a string.");
      if (result.length > maximum.name || new TextEncoder().encode(result).length > maximum.name) {
        throw new FormatError("budget-exceeded", "LHA decoded name exceeds policy.");
      }
      return result;
    };
    const decodedName = decode(directory, "directory") + decode(name, "name");
    if (new TextEncoder().encode(decodedName).length > maximum.name) {
      throw new FormatError("budget-exceeded", "LHA combined name exceeds policy.");
    }
    budget.decoded(new TextEncoder().encode(decodedName).length);
    options.signal?.throwIfAborted();
    const offset = at + fullSize;
    if (storedSize > size - offset) throw invalid("LHA member payload exceeds the source snapshot.");
    const fileType = mode === undefined ? 0 : mode & 0xf000;
    const kind = fileType !== 0 && fileType !== 0x8000 && fileType !== 0x4000
      ? "special"
      : method === "-lhd-"
      ? "directory"
      : fileType === 0x4000
      ? "special"
      : "file";
    if (method === "-lh0-" && storedSize !== originalSize) throw invalid("LHA stored member size fields disagree.");
    if (method === "-lhd-" && (storedSize !== 0 || originalSize !== 0)) {
      throw unsupported("LHA directory with payload is unsupported.");
    }
    const entry: LhaEntryType = Object.freeze({
      id: entries.length,
      level,
      method,
      name: decodedName,
      get rawName() {
        return name.slice();
      },
      get rawDirectory() {
        return directory.slice();
      },
      kind,
      readable: kind === "file" && method === "-lh0-",
      headerOffset: at,
      headerSize: fullSize,
      offset,
      size: originalSize,
      storedSize,
      crc16: crc,
      headerIntegrity: common === undefined
        ? "sum-verified"
        : level === 2
        ? "crc16-verified"
        : "sum-and-crc16-verified",
      ...(os === undefined ? {} : { os }),
      ...(mode === undefined ? {} : { mode }),
      extensions: Object.freeze(extensions),
    });
    entries.push(entry);
    at = offset + storedSize;
  }
  if (!ended) throw invalid("LHA archive lacks its single zero-byte terminator.");
  options.signal?.throwIfAborted();
  return Object.freeze(
    new Archive({
      source,
      options: {
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
      },
      local,
      entries,
      identity,
      stability,
      work: budget.inspect(),
    }),
  );
}

export type {
  LhaArchive,
  LhaEntryType,
  LhaMemberOptionsType,
  LhaOpenOptionsType,
  LhaReadOptionsType,
  LhaReadType,
} from "./types.ts";
