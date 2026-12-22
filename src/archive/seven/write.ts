/** Create bounded, unencrypted 7z archives with one COPY stream per nonempty file. @module */
import { isBytes, toView } from "../../bytes.ts";
import { assertInteger } from "../../format/budget.ts";
import { FormatError } from "../../format/error.ts";
import { checksum } from "./cursor.ts";

/** A file with borrowed bytes or an explicit directory. Names are relative to the archive root. */
export type SevenWriteEntryType =
  | {
    /** Relative path with slash separators. The writer preserves its Unicode spelling. */
    readonly name: string;
    /** File bytes are borrowed for the duration of the synchronous call. */
    readonly bytes: Uint8Array;
    /** Defaults to a file. */
    readonly kind?: "file";
  }
  | {
    /** Relative directory path without a trailing slash. */
    readonly name: string;
    /** Emits a directory even when it has no children. */
    readonly kind: "directory";
  };

/** Bounds the buffered writer before it allocates the archive or copies a payload. */
export interface SevenWriteOptionsType {
  /** Maximum complete archive length in bytes. Defaults to 64 MiB. */
  readonly maxArchiveBytes?: number;
  /** Maximum encoded directory length in bytes. Defaults to 4 MiB. */
  readonly maxHeaderBytes?: number;
  /** Maximum number of entries, including directories. Defaults to 4096. */
  readonly maxEntries?: number;
}

interface EntryType {
  readonly name: string;
  readonly bytes: Uint8Array | undefined;
}

const id = {
  end: 0,
  header: 1,
  streams: 4,
  files: 5,
  pack: 6,
  unpack: 7,
  size: 9,
  crc: 10,
  folder: 11,
  unpackSize: 12,
  emptyStream: 14,
  emptyFile: 15,
  name: 17,
} as const;

const empty = new Uint8Array();

/**
 * Create one owned archive from stable, already buffered inputs. Each nonempty file uses its own COPY stream.
 * Empty files, explicit directories and the supplied order are preserved. This writer creates a new archive
 * from its entries. It has no policy for copying metadata or rewriting a previously opened archive.
 */
export function writeSeven(
  input: readonly SevenWriteEntryType[],
  { maxArchiveBytes = 64 * 1024 * 1024, maxHeaderBytes = 4 * 1024 * 1024, maxEntries = 4096 }: SevenWriteOptionsType =
    {},
): Uint8Array<ArrayBuffer> {
  assertInteger(maxArchiveBytes, "7z archive byte limit");
  assertInteger(maxHeaderBytes, "7z header byte limit");
  assertInteger(maxEntries, "7z entry limit");
  if (input.length > maxEntries) throw budget();
  const entries: EntryType[] = [];
  const paths = new Map<string, "file" | "directory" | "implicit">();
  let packed = 0;
  // The name property starts with its inline flag and holds one trailing UTF-16 NUL per entry.
  let names = 1;
  for (const entry of input) {
    const { name, kind = "file" } = entry;
    if (typeof name !== "string" || (kind !== "file" && kind !== "directory")) {
      throw new TypeError("A 7z entry needs a relative name and a file or directory kind.");
    }
    names += (name.length + 1) * 2;
    if (entries.length >= maxEntries || names > maxHeaderBytes || names > maxArchiveBytes) throw budget();
    admitName(name, kind, paths);
    const source = "bytes" in entry ? entry.bytes : undefined;
    if (kind === "file" ? !isBytes(source) : source !== undefined) {
      throw new TypeError("7z files need readable bytes and directories cannot hold data.");
    }
    const bytes = source === undefined ? undefined : toView(source);
    if (bytes) {
      if (bytes.length > maxArchiveBytes - packed) throw budget();
      packed += bytes.length;
    }
    entries.push({ name, bytes });
  }

  const sizes = entries.flatMap(({ bytes }) => bytes?.length ? [bytes.length] : []);
  const emptyStreams = mask(entries.map(({ bytes }) => !bytes?.length));
  const emptyFiles = mask(entries.filter(({ bytes }) => !bytes?.length).map(({ bytes }) => bytes !== undefined));
  const layout = { entries, sizes, names, emptyStreams, emptyFiles };
  const headerBytes = header(layout);
  if (headerBytes > maxHeaderBytes || headerBytes > maxArchiveBytes - 32 - packed) throw budget();

  const output = new Uint8Array(32 + packed + headerBytes);
  let offset = 32;
  const checks: number[] = [];
  for (const { bytes } of entries) {
    if (!bytes?.length) continue;
    output.set(bytes, offset);
    checks.push(checksum(output.subarray(offset, offset + bytes.length)));
    offset += bytes.length;
  }

  const next = output.subarray(offset);
  header(layout, next, checks);
  output.set([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]);
  const signature = new DataView(output.buffer);
  signature.setBigUint64(12, BigInt(packed), true);
  signature.setBigUint64(20, BigInt(headerBytes), true);
  signature.setUint32(28, checksum(next), true);
  signature.setUint32(8, checksum(output.subarray(12, 32)), true);
  return output;
}

/** Match the encoded namespace before copying data so a file cannot also act as a directory. */
function admitName(name: string, kind: "file" | "directory", paths: Map<string, "file" | "directory" | "implicit">) {
  if (name.length > 8192) throw budget();
  const parts = name.split("/");
  if (
    !name.isWellFormed() || /[\\:\p{Cc}]/u.test(name) ||
    parts.some((part) => part.length === 0 || part === "." || part === "..")
  ) throw new TypeError("7z names require relative, well-formed paths without empty or dot components.");
  if (parts.length > 64) throw budget();

  let path = "";
  for (const [index, part] of parts.entries()) {
    path += "/" + part;
    const before = paths.get(path);
    if (index === parts.length - 1) {
      if (before !== undefined && (before !== "implicit" || kind === "file")) {
        throw new TypeError("7z entry collides with an existing path.");
      }
      paths.set(path, kind);
    } else {
      if (before === "file") throw new TypeError("7z entry has a file as its parent.");
      if (before === undefined) paths.set(path, "implicit");
    }
  }
}

function budget(): FormatError {
  return new FormatError("budget-exceeded", "7z writer limit exceeded.");
}

/** Pack flags from the high bit down. No bytes are needed when no flag is set. */
function mask(flags: readonly boolean[]): Uint8Array {
  if (!flags.some(Boolean)) return empty;
  const bytes = new Uint8Array(Math.ceil(flags.length / 8));
  for (const [index, flag] of flags.entries()) {
    if (flag) bytes[index >>> 3] = bytes[index >>> 3]! | (0x80 >>> (index & 7));
  }
  return bytes;
}

interface HeaderType {
  readonly entries: readonly EntryType[];
  readonly sizes: readonly number[];
  readonly names: number;
  readonly emptyStreams: Uint8Array;
  readonly emptyFiles: Uint8Array;
}

/** Run the same framing once to measure and once to emit, including the CRC slots. */
function header(
  { entries, sizes, names, emptyStreams, emptyFiles }: HeaderType,
  output?: Uint8Array,
  checks?: readonly number[],
): number {
  if (entries.length === 0) return 0;
  let at = 0;
  const byte = (value: number) => {
    if (output) output[at] = value;
    at++;
  };
  const number = (value: number) => {
    const wide = BigInt(value);
    let mask = 0x80;
    let prefix = 0;
    let count = 0;
    while (count < 8 && wide >= 1n << BigInt(7 * (count + 1))) {
      prefix |= mask;
      mask >>>= 1;
      count++;
    }
    byte(prefix | Number(wide >> BigInt(count * 8)));
    for (let index = 0; index < count; index++) byte(Number((wide >> BigInt(index * 8)) & 255n));
  };
  const flags = (property: number, value: Uint8Array) => {
    if (value.length === 0) return;
    byte(property);
    number(value.length);
    output?.set(value, at);
    at += value.length;
  };
  byte(id.header);
  if (sizes.length > 0) {
    byte(id.streams);
    byte(id.pack);
    number(0);
    number(sizes.length);
    byte(id.size);
    for (const size of sizes) number(size);
    byte(id.end);
    byte(id.unpack);
    byte(id.folder);
    number(sizes.length);
    byte(0); // Inline folders.
    for (const _ of sizes) {
      byte(1); // One coder.
      byte(1); // One-byte method ID, with no properties or alternate streams.
      byte(0); // COPY.
    }
    byte(id.unpackSize);
    for (const size of sizes) number(size);
    byte(id.crc);
    byte(1); // Every folder has a CRC.
    const view = output && new DataView(output.buffer, output.byteOffset, output.byteLength);
    for (const [index] of sizes.entries()) {
      if (view) view.setUint32(at, checks![index]!, true);
      at += 4;
    }
    byte(id.end);
    byte(id.end);
  }
  byte(id.files);
  number(entries.length);
  flags(id.emptyStream, emptyStreams);
  flags(id.emptyFile, emptyFiles);
  byte(id.name);
  number(names);
  byte(0); // Inline UTF-16LE names, even when the source strings include surrogate pairs.
  // Name widths are known during admission, so the sizing pass need not visit their code units.
  if (output) {
    for (const { name } of entries) {
      for (let index = 0; index < name.length; index++) {
        const unit = name.charCodeAt(index);
        byte(unit & 255);
        byte(unit >>> 8);
      }
      byte(0);
      byte(0);
    }
  } else at += names - 1;
  byte(id.end);
  byte(id.end);
  return at;
}
