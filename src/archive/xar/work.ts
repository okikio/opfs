/** XML field readers, digest checks, the read budget and checked heap reads that XAR open and reads share. @module */
import { assertAtMost, FormatBudget } from "../../format/budget.ts";
import type { XmlElement } from "@std/xml/types";
import type { ByteSource } from "../../source.ts";
import { close } from "../../close.ts";
import { createBzipDecoder } from "../../codec/bzip/mod.ts";
import { createLzmaDecoder } from "../../codec/lzma/mod.ts";
import { openXz } from "../xz/mod.ts";
import { decompressStream } from "../../codec/native.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { XarChecksumType, XarExtentType } from "./types.ts";
/** Parsed authority data is separate from public physical extents and opaque EA metadata. */
export interface DataType {
  readonly extent: XarExtentType;
  readonly archived?: XarChecksumType;
  readonly extracted?: XarChecksumType;
}
/** Returns the child elements of a node. */
export function elements(node: XmlElement): XmlElement[] {
  return node.children.filter((child): child is XmlElement => child.type === "element");
}
/** Authority fields are direct children. Descendant lookups could read an EA's offset as file data. */
export function child(node: XmlElement, name: string): XmlElement | undefined {
  const matches = elements(node).filter((item) => item.name.raw === name);
  if (matches.length > 1) throw invalid(`Duplicate XAR ${name} field.`);
  return matches[0];
}
/** Returns the text content of a node. */
export function readText(node: XmlElement): string {
  if (elements(node).length) throw invalid("XAR scalar contains nested elements.");
  return node.children.map((part) => part.type === "text" || part.type === "cdata" ? part.text : "").join("");
}
/** Returns the text of the one child element with the given name, and fails when there is not exactly one. */
export function scalar(node: XmlElement, name: string): string {
  const value = child(node, name);
  if (!value) throw invalid(`Missing XAR ${name} field.`);
  return readText(value);
}
/** Parses a decimal integer and fails when it is not a safe integer. */
export function decimal(value: string): number {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw invalid("XAR integer must be canonical unsigned decimal.");
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw unsupported("XAR integer exceeds exact JavaScript range.");
  return number;
}
/** Reads a big-endian 64-bit integer and fails when it is not a safe integer. */
export function wide(view: DataView, offset: number): number {
  const number = view.getBigUint64(offset);
  if (number > BigInt(Number.MAX_SAFE_INTEGER)) throw unsupported("XAR extent exceeds exact JavaScript range.");
  return Number(number);
}
/** Maps a XAR checksum name to its Web Crypto name and digest size. */
export function algorithm(name: string): { name: string; size: number } {
  switch (name) {
    case "sha1":
      return { name: "SHA-1", size: 20 };
    case "sha256":
      return { name: "SHA-256", size: 32 };
    case "sha512":
      return { name: "SHA-512", size: 64 };
    default:
      throw unsupported("XAR checksum algorithm is not supported.");
  }
}
/** Reads an `archived-checksum` or `extracted-checksum` element, when there is one. */
export function digestOf(node: XmlElement, name: string): XarChecksumType | undefined {
  const value = child(node, name);
  if (!value) return undefined;
  const nameOf = value.attributes.style;
  if (!nameOf) throw invalid("XAR checksum requires a style.");
  const hex = readText(value);
  if (!/^[0-9a-fA-F]+$/.test(hex) || hex.length % 2) throw invalid("XAR checksum must be hexadecimal.");
  if (["sha1", "sha256", "sha512"].includes(nameOf) && hex.length !== algorithm(nameOf).size * 2) {
    throw invalid("XAR checksum length disagrees with algorithm.");
  }
  return Object.freeze({ algorithm: nameOf, hex: hex.toLowerCase() });
}
/** Whole-buffer WebCrypto is explicit and bounded; it is not a streaming digest implementation. */
export async function check(
  bytes: Uint8Array,
  digest: XarChecksumType,
  subtle: Pick<SubtleCrypto, "digest">,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  const value = new Uint8Array(await subtle.digest(algorithm(digest.algorithm).name, new Uint8Array(bytes).buffer));
  signal?.throwIfAborted();
  const hex = Array.from(value, (byte) => byte.toString(16).padStart(2, "0")).join("");
  if (hex !== digest.hex) throw new FormatError("checksum-mismatch", "XAR checksum mismatch.");
}
/** Reserve aggregate source work before a collection buffer is allocated, then consume that credit exactly once. */
export class XarBudget {
  readonly work: FormatBudget;
  readonly #reserve: (kind: keyof FormatWorkType, count: number) => void;
  #sourceCredit = 0;
  #requestCredit = 0;
  constructor(
    source: ByteSource,
    options: FormatLimitsType,
    signal: AbortSignal | undefined,
    reserve: (kind: keyof FormatWorkType, count: number) => void,
  ) {
    this.#reserve = reserve;
    this.work = new FormatBudget(source, {
      ...options,
      ledger: {
        reserve: (kind, count) => {
          if (kind === "sourceBytes" && this.#sourceCredit >= count) this.#sourceCredit -= count;
          else if (kind === "requests" && this.#requestCredit >= count) this.#requestCredit -= count;
          else reserve(kind, count);
        },
        inspect: () => this.work.inspect(),
      },
    }, signal);
  }
  get limits() {
    return this.work.limits;
  }
  inspect(): FormatWorkType {
    return this.work.inspect();
  }
  read(offset: number, length: number): Promise<Uint8Array> {
    return this.work.read(offset, length);
  }
  decoded(count: number): void {
    this.work.decoded(count);
  }
  output(count: number): void {
    this.work.output(count);
  }
  /** Reserve one complete physical extent before its collection starts. */
  admitSource(length: number, requests: number): void {
    assertAtMost(length, this.limits.maxSourceBytes - this.inspect().sourceBytes, "XAR source bytes");
    assertAtMost(requests, this.limits.maxRequests - this.inspect().requests, "XAR requests");
    this.admit(length, requests);
  }
  admit(length: number, requests: number): void {
    this.#reserve("sourceBytes", length);
    this.#sourceCredit += length;
    this.#reserve("requests", requests);
    this.#requestCredit += requests;
  }
}
/** Read source chunks into one admitted destination; native source buffers remain borrowed. */
export async function collect(work: XarBudget, offset: number, length: number, admitted = false): Promise<Uint8Array> {
  if (!admitted) work.admitSource(length, Math.ceil(length / 65536));
  const output = new Uint8Array(length);
  for (let done = 0; done < length;) {
    const chunk = await work.read(offset + done, Math.min(65536, length - done));
    output.set(chunk, done);
    done += chunk.length;
  }
  return output;
}
/** Decode one admitted member. Retire the codec reader before returning owned bytes. */
export async function inflate(bytes: Uint8Array, size: number, signal?: AbortSignal): Promise<Uint8Array> {
  let offset = 0;
  const input = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset === bytes.length) {
        controller.close();
        return;
      }
      const chunk = bytes.subarray(offset, offset + 65536);
      offset += chunk.length;
      controller.enqueue(chunk);
    },
  }, { highWaterMark: 0 });
  return await exact(
    decompressStream(input, "deflate", {
      ...(signal ? { signal } : {}),
      maxSourceBytes: bytes.length,
      maxDecodedBytes: size,
      maxOutputBytes: size,
      maxRequests: Math.ceil(bytes.length / 65536) + 1,
    }),
    size,
  );
}

/** Decode a private BZip2 extent and charge its transform and replay work to the archive call. */
export async function unbzip(
  bytes: Uint8Array,
  size: number,
  work: XarBudget,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const decoder = createBzipDecoder(packedSource(bytes), codecLimits(bytes.length, size, work, signal));
  return await exact(decoder.stream, size, decoder.finished);
}

/** Decode one LZMA-Alone member with agreeing container and codec widths. */
export async function unlzma(
  bytes: Uint8Array,
  size: number,
  work: XarBudget,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (bytes.length < 13) throw invalid("XAR LZMA member has a truncated header.");
  const declared = new DataView(bytes.buffer, bytes.byteOffset, 13).getBigUint64(5, true);
  if (declared !== 0xffffffffffffffffn && declared !== BigInt(size)) {
    throw invalid("XAR LZMA header size disagrees with TOC.");
  }
  const decoder = createLzmaDecoder(packedSource(bytes), {
    ...codecLimits(bytes.length, size, work, signal),
    format: "alone",
  });
  return await exact(decoder.stream, size, decoder.finished);
}

/** Check the entire indexed XZ member, even when the outer preview selects no bytes. */
export async function unxz(
  bytes: Uint8Array,
  size: number,
  work: XarBudget,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const maxBlocks = 65_536;
  const limits = {
    ...codecLimits(bytes.length, size, work, signal),
    // The nested reader reads both block headers and individual fields from
    // the materialized member. These reads never re-acquire the outer source.
    maxSourceBytes: bytes.length * 2,
    maxRequests: 5 * maxBlocks + Math.ceil(bytes.length / 65536) + 32,
  };
  const archive = await openXz(packedSource(bytes), { ...limits, maxBlocks });
  if (archive.size !== size) throw invalid("XAR XZ index size disagrees with TOC.");
  return (await archive.read({ ...limits, length: size, verify: true })).bytes;
}

/** The archive already owns and admitted this complete packed extent. */
function packedSource(bytes: Uint8Array): ByteSource {
  return {
    size: bytes.length,
    stability: "immutable",
    async read(offset, count) {
      return bytes.subarray(offset, offset + count);
    },
  };
}

/** Charge internal decode work to the owning archive read without charging its source and output twice. */
function codecLimits(packed: number, size: number, work: XarBudget, signal?: AbortSignal) {
  return {
    ...(signal ? { signal } : {}),
    maxSourceBytes: packed,
    maxDecodedBytes: Math.min(64 * 1024 * 1024, work.limits.maxDecodedBytes - work.inspect().decodedBytes),
    maxOutputBytes: size,
    ledger: {
      reserve(kind: keyof FormatWorkType, count: number) {
        if (kind === "decodedBytes") work.decoded(count);
      },
      inspect: () => work.inspect(),
    },
  };
}

/** Keep decoded bytes private and join the codec before returning the admitted allocation. */
async function exact(
  stream: ReadableStream<Uint8Array>,
  size: number,
  finished?: Promise<unknown>,
): Promise<Uint8Array> {
  const output = new Uint8Array(size);
  const reader = stream.getReader();
  let done = false, readFailed = false;
  let used = 0;
  try {
    while (true) {
      let next: Awaited<ReturnType<typeof reader.read>>;
      try {
        next = await reader.read();
      } catch (reason) {
        readFailed = true;
        throw reason;
      }
      if (next.done) {
        done = true;
        break;
      }
      assertAtMost(next.value.length, size - used, "XAR decoded size");
      output.set(next.value, used);
      used += next.value.length;
    }
    if (finished) await finished;
    if (used !== size) throw invalid("XAR decoded length disagrees with TOC.");
  } catch (error) {
    await close([async () => {
      if (!done && !readFailed) await reader.cancel(error);
    }, async () => {
      await finished?.catch((reason) => {
        if (reason !== error) throw reason;
      });
    }, () => reader.releaseLock()], [error]);
    throw error;
  }
  reader.releaseLock();
  return output;
}
