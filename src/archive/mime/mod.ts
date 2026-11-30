/** Bounded physical MIME indexing and explicit transfer-decoded previews. @module */
import { assertAtMost, assertInteger, FormatBudget } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type {
  MimeArchive,
  MimeEntryType,
  MimeOpenOptionsType,
  MimePrefixOptionsType,
  MimeReadOptionsType,
  MimeReadType,
} from "./types.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** One parameter of a header field, such as `charset=utf-8`. */
interface ParameterType {
  name: string;
  value: string;
}
/** A parsed `Content-Type` value: the media type and its parameters. */
interface MediaType {
  value: string;
  parameters: ParameterType[];
}
/** Child extent ends only at its parent delimiter; no mutable record escapes opening. */
interface PendingType {
  entry: MimeEntryType;
  boundary: string | undefined;
  end: number;
}
/** Each active ancestor owns one current child and requires its own closing delimiter. */
interface MultipartType {
  part: PendingType;
  child: PendingType | undefined;
  children: number;
}
/** RFC 2045 tokens exclude whitespace, controls and MIME separators. */
const mimeToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
/** Only fields that control this parser need singleton admission; identity/display fields stay ordered. */
const interpreted = new Set(["content-type", "content-transfer-encoding", "content-disposition", "mime-version"]);

/**
 * Indexes an email message (`.eml`) or any MIME document, part by part, without decoding a body.
 *
 * Opening reads the headers of every part and scans multipart bodies for their boundaries once. It records each
 * part's media type, charset, transfer encoding, file name and byte extent. A part's body is decoded only when you
 * call `read` or `prefix`; `readRaw` and `readHeaders` return the stored bytes. Lines must end in CRLF.
 *
 * The reader never renders HTML, follows a `cid:` or URL reference, checks a signature or decrypts a body. It marks
 * signed and encrypted parts in `protection` instead, so you can tell an unverified signature from a verified one.
 * Header bytes that are not ASCII are refused unless you set `utf8Headers`. The `max*` options bound part count,
 * nesting, header size and boundary padding; a passed limit throws `FormatError` with code `budget-exceeded`.
 *
 * @example List the attachments of a message and read the first 200 bytes of each.
 * ```ts
 * import { openMime } from "@okikio/opfs/archive/mime";
 * import { createBlobSource } from "@okikio/opfs/source";
 *
 * const message = await openMime(createBlobSource(file));
 * for (const part of message.entries) {
 *   if (part.filename === undefined) continue;
 *   const preview = await message.prefix(part.id, 200);
 *   console.log(part.filename, part.type, preview.bytes.byteLength);
 * }
 * ```
 */
export async function openMime(input: ByteSource, options: MimeOpenOptionsType = {}): Promise<MimeArchive> {
  // Preserve the admitted source capabilities even if its descriptor is later mutated.
  const source: ByteSource = {
    size: input.size,
    ...(input.identity === undefined ? {} : { identity: input.identity }),
    ...(input.stability === undefined ? {} : { stability: input.stability }),
    read: input.read.bind(input),
  };
  if (!source.stability && !options.allowUnverifiedSource) {
    throw unsupported("MIME indexing requires source stability or explicit acceptance.");
  }
  const policy: PolicyType = {
    parts: options.maxParts ?? 1000,
    depth: options.maxDepth ?? 16,
    header: options.maxHeaderBytes ?? 65536,
    line: options.maxLineBytes ?? 998,
    fields: options.maxFields ?? 128,
    metadata: options.maxMetadataBytes ?? 4 * 1024 * 1024,
    padding: options.maxBoundaryPadding ?? 256,
    chunk: options.maxChunkBytes ?? 4096,
  };
  for (const [name, value] of Object.entries(policy)) assertInteger(value, name);
  assertInteger(policy.padding + 74, "Boundary candidate extent");
  if (policy.chunk < 1 || policy.chunk > 65536) throw new RangeError("MIME chunk ceiling must be 1..65536 bytes.");
  const budget = new FormatBudget(source, options, options.signal);
  const index: IndexType = {
    wire: new MimeCursor(source.size, 0, budget, policy.chunk, true),
    pending: [],
    policy,
    utf8Headers: options.utf8Headers ?? false,
    size: source.size,
    metadata: 0,
  };
  const root = await parsePart(index, undefined, 0);
  if (root.boundary) await scanParts(index, root);
  const entries = Object.freeze(
    index.pending.map((record) => Object.freeze({ ...record.entry, size: record.end - record.entry.offset })),
  );
  return Object.freeze(new Archive(source, entries, budget.inspect(), policy.chunk));
}
/** Resolved open limits; see the `max*` fields of {@link MimeOpenOptionsType}. */
interface PolicyType {
  readonly parts: number;
  readonly depth: number;
  readonly header: number;
  readonly line: number;
  readonly fields: number;
  readonly metadata: number;
  readonly padding: number;
  readonly chunk: number;
}
/**
 * State of one {@link openMime} index pass.
 *
 * The cursor only moves forward, so {@link parsePart} and {@link scanParts}
 * share this object instead of closures. `pending` keeps parts in file order,
 * which is also their ID order. `metadata` counts header bytes across all
 * parts against `policy.metadata`.
 */
interface IndexType {
  readonly wire: MimeCursor;
  readonly pending: PendingType[];
  readonly policy: PolicyType;
  readonly utf8Headers: boolean;
  /** Source size, the end of the last part until a boundary ends it sooner. */
  readonly size: number;
  metadata: number;
}

/**
 * Reads the header block of the next part and records it.
 *
 * The cursor must be at the start of the part's headers. On return it is at
 * the first body byte. The part's `end` is the source end until
 * {@link scanParts} finds the boundary that closes it.
 */
async function parsePart(index: IndexType, parent: MultipartType | undefined, depth: number): Promise<PendingType> {
  assertAtMost(index.pending.length + 1, index.policy.parts, "MIME part count");
  assertAtMost(depth, index.policy.depth, "MIME nesting depth");
  const start = index.wire.offset;
  const fields: { name: string; value: string }[] = [];
  const seen = new Set<string>();
  while (true) {
    const allowance = Math.min(
      index.policy.header - (index.wire.offset - start),
      index.policy.metadata - index.metadata,
    );
    const line = await index.wire.line(index.policy.line, allowance, true);
    index.metadata += line.length + 2;
    if (!line.crlf) throw invalid("MIME headers require a blank CRLF line before the body.");
    let value: string;
    if (!index.utf8Headers && line.bytes.some((byte) => byte > 127)) {
      throw unsupported("Non-ASCII mail headers require utf8Headers.");
    }
    try {
      value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(line.bytes);
    } catch {
      throw invalid("Invalid UTF8 MIME header.");
    }
    if (line.bytes.some((byte) => (byte < 32 && byte !== 9) || byte === 127)) {
      throw invalid("Control byte in MIME header.");
    }
    if (!value) break;
    if (/^[ \t]/.test(value)) {
      const previous = fields.at(-1);
      if (!previous) throw invalid("MIME folded header has no preceding field.");
      previous.value += value;
      continue;
    }
    assertAtMost(fields.length + 1, index.policy.fields, "MIME field count");
    const colon = value.indexOf(":");
    const name = value.slice(0, colon);
    if (colon < 1 || !/^[\x21-\x39\x3b-\x7e]+$/.test(name)) throw invalid("Invalid MIME field name.");
    const lower = name.toLowerCase();
    if (interpreted.has(lower) && seen.has(lower)) throw invalid("Ambiguous duplicate MIME interpretation field.");
    seen.add(lower);
    fields.push({ name, value: value.slice(colon + 1) });
  }
  const get = (name: string): string | undefined =>
    fields.find((field) => field.name.toLowerCase() === name)?.value.replace(/^[ \t]+|[ \t]+$/g, "");
  const version = get("mime-version");
  if (version && version !== "1.0") {
    throw unsupported("Only literal MIME-Version 1.0 is supported; comments/obsolete syntax are not interpreted.");
  }
  const fallback = parent?.part.entry.type === "multipart/digest" ? "message/rfc822" : "text/plain";
  const media = parseMedia(get("content-type") ?? fallback, true);
  const disposition = get("content-disposition");
  const naming = disposition ? parseMedia(disposition, false) : undefined;
  const filename = filenameOf(
    naming?.parameters ?? media.parameters.filter((parameter) => parameter.name.startsWith("name")),
    naming ? "filename" : "name",
  );
  const encoding = (get("content-transfer-encoding") ?? "7bit").toLowerCase();
  if (!mimeToken.test(encoding)) throw unsupported("Unsupported MIME transfer encoding syntax.");
  const boundary = media.value.startsWith("multipart/")
    ? media.parameters.find((parameter) => parameter.name === "boundary")?.value
    : undefined;
  if (media.value.startsWith("multipart/")) {
    if (!boundary || !/^[0-9A-Za-z'()+_,\-./:=? ]{1,70}$/.test(boundary) || boundary.endsWith(" ")) {
      throw invalid("Invalid MIME multipart boundary.");
    }
    if (!["7bit", "8bit", "binary"].includes(encoding)) {
      throw unsupported("Multipart transfer encoding cannot be base64 or quoted-printable.");
    }
  }
  let protection = parent?.part.entry.protection ?? "none";
  if (media.value === "multipart/signed") protection = "signed-unverified";
  if (media.value === "multipart/encrypted" || media.value === "application/pgp-encrypted") {
    protection = "encrypted-opaque";
  }
  if (["application/pkcs7-signature", "application/pgp-signature"].includes(media.value)) {
    protection = "signed-unverified";
  }
  if (["application/pkcs7-mime", "application/x-pkcs7-mime"].includes(media.value)) {
    const smime = media.parameters.find((parameter) => parameter.name === "smime-type")?.value.toLowerCase();
    protection = smime === "signed-data"
      ? "signed-unverified"
      : smime === "enveloped-data" || smime === "authenveloped-data"
      ? "encrypted-opaque"
      : "opaque-security";
  }
  const entry: MimeEntryType = {
    id: index.pending.length,
    parent: parent?.part.entry.id ?? null,
    type: media.value,
    charset: media.parameters.find((parameter) => parameter.name === "charset")?.value ??
      (media.value.startsWith("text/") ? "us-ascii" : undefined),
    encoding,
    fields: Object.freeze(fields.map((field) => Object.freeze(field))),
    headerOffset: start,
    headerSize: index.wire.offset - start,
    offset: index.wire.offset,
    size: 0,
    filename: filename.value,
    filenameStatus: filename.status,
    protection,
  };
  const result = { entry, boundary, end: index.size };
  index.pending.push(result);
  return result;
}
/**
 * Scans the body of a multipart root for boundaries and indexes each child.
 *
 * One pass over the wire bytes: each line that starts with an open boundary
 * either ends the current child and starts the next one, or closes the
 * multipart. Nested multiparts push onto the stack; an outer boundary seen
 * before an inner one closes is refused, because the nesting would be unclear.
 */
async function scanParts(index: IndexType, root: PendingType): Promise<void> {
  const stack: MultipartType[] = [{ part: root, child: undefined, children: 0 }];
  while (index.wire.offset < index.size) {
    const line = await index.wire.line(74 + index.policy.padding, Infinity, false);
    let matched = -1;
    let closing = false;
    const prefix = new TextDecoder().decode(line.bytes);
    if (!line.tailWhitespace) continue;
    for (let level = stack.length - 1; level >= 0; level--) {
      const state = stack[level]!;
      const marker = `--${state.part.boundary!}`;
      if (!prefix.startsWith(marker)) continue;
      let suffix = prefix.slice(marker.length);
      const close = suffix.startsWith("--");
      if (close) suffix = suffix.slice(2);
      if (!/^[ \t]*$/.test(suffix)) continue;
      const padding = line.length - marker.length - (close ? 2 : 0);
      assertAtMost(padding, index.policy.padding, "MIME boundary padding");
      matched = level;
      closing = close;
      break;
    }
    if (matched < 0) continue;
    if (matched !== stack.length - 1) {
      throw invalid("Outer MIME boundary encountered before nested multipart closed.");
    }
    const state = stack[matched]!;
    if (state.child) state.child.end = Math.max(state.child.entry.offset, line.start - 2);
    if (closing) {
      if (!state.children) throw invalid("MIME multipart contains no parts.");
      stack.pop();
      if (!stack.length) {
        // Epilogue remains inert but is scanned/charged under the same finite work budget.
        while (await index.wire.next() !== undefined) { /* bounded cursor owns reads */ }
        break;
      }
    } else {
      if (!line.crlf) throw invalid("MIME opening boundary requires CRLF before part headers.");
      const child = await parsePart(index, state, stack.length);
      state.child = child;
      state.children++;
      if (child.boundary) {
        if (
          stack.some((ancestor) =>
            ancestor.part.boundary!.startsWith(child.boundary!) || child.boundary!.startsWith(ancestor.part.boundary!)
          )
        ) {
          throw unsupported("Prefix-colliding ancestor MIME boundaries are unsupported.");
        }
        stack.push({ part: child, child: undefined, children: 0 });
      }
    }
  }
  if (stack.length) throw invalid("MIME multipart is missing its closing boundary.");
}

/**
 * The index that {@link openMime} returns.
 *
 * The methods are on the prototype and read the frozen entry list, so one
 * archive costs its entries and two fields. Reads charge a new budget per call
 * and never change the index.
 */
class Archive implements MimeArchive {
  readonly entries: readonly MimeEntryType[];
  readonly work: FormatWorkType;
  readonly source: MimeArchive["source"];
  readonly #source: ByteSource;
  readonly #chunk: number;

  constructor(source: ByteSource, entries: readonly MimeEntryType[], work: FormatWorkType, chunk: number) {
    this.entries = entries;
    this.work = work;
    this.source = Object.freeze({
      ...(source.identity === undefined ? {} : { identity: source.identity }),
      stability: source.stability ?? "unverified",
    });
    this.#source = source;
    this.#chunk = chunk;
  }

  read(id: number, options: MimeReadOptionsType = {}): Promise<MimeReadType> {
    return this.#decode(id, options);
  }

  prefix(id: number, maximum: number, options: MimePrefixOptionsType = {}): Promise<MimeReadType> {
    assertInteger(maximum, "Prefix byte limit");
    return this.#decode(id, options, maximum);
  }

  readRaw(id: number, options: MimeReadOptionsType = {}): Promise<MimeReadType> {
    return this.#raw(id, options, false);
  }

  readHeaders(id: number, options: FormatLimitsType & { readonly signal?: AbortSignal } = {}): Promise<MimeReadType> {
    return this.#raw(id, options, true);
  }

  /** Returns entry `id`; `decode` refuses a multipart container, which has no own body to decode. */
  #at(id: number, decode = false): MimeEntryType {
    assertInteger(id, "MIME ordinal");
    const entry = this.entries[id];
    if (!entry) throw new RangeError("MIME ordinal does not exist.");
    if (decode && entry.type.startsWith("multipart/")) throw unsupported("Select a leaf MIME part for decoded reads.");
    return entry;
  }

  /** Reads the stored header block or body bytes of one entry, without decoding. */
  async #raw(id: number, readOptions: MimeReadOptionsType, headers: boolean): Promise<MimeReadType> {
    const entry = this.#at(id);
    const size = headers ? entry.headerSize : entry.size;
    const start = readOptions.offset ?? 0;
    const length = readOptions.length ?? size - start;
    assertInteger(start, "Raw offset");
    assertInteger(length, "Raw length");
    if (start > size || length > size - start) throw new RangeError("MIME raw range exceeds its extent.");
    const work = new FormatBudget(this.#source, readOptions, readOptions.signal);
    work.output(length);
    work.decoded(length);
    const bytes = await work.read((headers ? entry.headerOffset : entry.offset) + start, length);
    return { bytes, integrity: "none", complete: false, work: work.inspect() };
  }

  /** Decodes the transfer encoding of one leaf; `maximum` stops after that many output bytes. */
  async #decode(id: number, readOptions: MimeReadOptionsType, maximum?: number): Promise<MimeReadType> {
    const entry = this.#at(id, true);
    if (!["7bit", "8bit", "binary", "base64", "quoted-printable"].includes(entry.encoding)) {
      throw unsupported("Unknown MIME transfer encoding; use readRaw for opaque bytes.");
    }
    const start = readOptions.offset ?? 0;
    assertInteger(start, "Decoded offset");
    if (readOptions.length !== undefined) assertInteger(readOptions.length, "Decoded length");
    const work = new FormatBudget(this.#source, readOptions, readOptions.signal);
    readOptions.signal?.throwIfAborted();
    // Zero prefix means no examination, even for empty wire parts or high offsets.
    if (maximum === 0) return { bytes: new Uint8Array(), integrity: "none", complete: false, work: work.inspect() };
    const chunks: Uint8Array[] = [];
    let total = 0;
    let output = 0;
    let complete = true;
    for await (
      const chunk of decodePart(
        entry,
        work,
        this.#chunk,
        maximum === undefined ? 4096 : Math.max(1, Math.min(4096, maximum)),
      )
    ) {
      const from = Math.min(chunk.length, Math.max(0, start - total));
      const remaining = maximum === undefined
        ? (readOptions.length === undefined ? Infinity : readOptions.length - output)
        : maximum - output;
      const length = Math.min(chunk.length - from, remaining);
      if (length > 0) {
        work.output(length);
        chunks.push(chunk.slice(from, from + length));
        output += length;
      }
      total += chunk.length;
      if (!Number.isSafeInteger(total)) throw invalid("Decoded MIME extent exceeds safe arithmetic.");
      if (maximum !== undefined && output >= maximum) {
        complete = false;
        break;
      }
    }
    if (
      start > total || (maximum === undefined && readOptions.length !== undefined && readOptions.length > total - start)
    ) throw new RangeError("Decoded MIME range exceeds part.");
    const bytes = new Uint8Array(output);
    let cursor = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, cursor);
      cursor += chunk.length;
    }
    readOptions.signal?.throwIfAborted();
    return { bytes, integrity: "none", complete, work: work.inspect() };
  }
}

/** Token/quoted-string parser deliberately refuses comments and obsolete MIME syntax instead of guessing. */
function parseMedia(value: string, media: boolean): MediaType {
  let index = 0;
  const skip = () => {
    while (value[index] === " " || value[index] === "\t") index++;
  };
  function token(): string {
    const start = index;
    while (index < value.length && mimeToken.test(value[index]!)) index++;
    if (index === start) throw unsupported("Unsupported MIME parameter syntax, including comments/obsolete forms.");
    return value.slice(start, index);
  }
  skip();
  let kind = token().toLowerCase();
  if (media) {
    if (value[index++] !== "/") throw invalid("Invalid MIME media type.");
    kind += `/${token().toLowerCase()}`;
  }
  const parameters: ParameterType[] = [];
  const seen = new Set<string>();
  skip();
  while (index < value.length) {
    if (value[index++] !== ";") throw unsupported("Unsupported MIME parameter separator/comment.");
    skip();
    const name = token().toLowerCase();
    skip();
    if (value[index++] !== "=") throw invalid("MIME parameter requires equals.");
    skip();
    let parameter = "";
    if (value[index] === '"') {
      index++;
      let closed = false;
      while (index < value.length) {
        const character = value[index++]!;
        if (character === '"') {
          closed = true;
          break;
        }
        if (character === "\\") {
          if (index === value.length) throw invalid("Unclosed MIME quoted pair.");
          parameter += value[index++]!;
        } else parameter += character;
      }
      if (!closed) throw invalid("Unclosed MIME quoted string.");
    } else parameter = token();
    if (seen.has(name)) throw invalid("Duplicate MIME parameter.");
    seen.add(name);
    parameters.push({ name, value: parameter });
    skip();
  }
  return { value: kind, parameters };
}

/** Filenames are display metadata; unsupported encodings stay in raw fields and never become paths. */
function filenameOf(
  parameters: ParameterType[],
  key: string,
): { value: string | undefined; status: "missing" | "decoded" | "unsupported" } {
  const names = parameters.filter((parameter) => parameter.name === key || parameter.name.startsWith(`${key}*`));
  if (!names.length) return { value: undefined, status: "missing" };
  if (names.length !== 1) return { value: undefined, status: "unsupported" };
  const name = names[0]!;
  if (name.name === key) {
    if (/[^\x20-\x7e]|=\?/.test(name.value)) return { value: undefined, status: "unsupported" };
    return { value: name.value, status: "decoded" };
  }
  if (name.name !== `${key}*`) return { value: undefined, status: "unsupported" };
  const match = /^([^']*)'[^']*'(.*)$/.exec(name.value);
  if (!match || !/^(utf-8|us-ascii)$/i.test(match[1]!)) return { value: undefined, status: "unsupported" };
  const bytes: number[] = [];
  for (let index = 0; index < match[2]!.length; index++) {
    const character = match[2]![index]!;
    if (character === "%") {
      const hex = match[2]!.slice(index + 1, index + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return { value: undefined, status: "unsupported" };
      bytes.push(parseInt(hex, 16));
      index += 2;
    } else {
      if (!/^[!#$&+.^_`|~0-9A-Za-z-]$/.test(character)) return { value: undefined, status: "unsupported" };
      bytes.push(character.charCodeAt(0));
    }
  }
  if (match[1]!.toLowerCase() === "us-ascii" && bytes.some((byte) => byte > 127)) {
    return { value: undefined, status: "unsupported" };
  }
  try {
    const value = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes));
    return { value, status: "decoded" };
  } catch {
    return { value: undefined, status: "unsupported" };
  }
}

/** Fixed lookahead bounds memory even for binary bodies with arbitrarily long physical lines. */
class MimeCursor {
  offset: number;
  readonly #end: number;
  readonly #budget: FormatBudget;
  readonly #chunkSize: number;
  readonly #scan: boolean;
  #bytes: Uint8Array = new Uint8Array();
  #index = 0;
  constructor(end: number, offset: number, budget: FormatBudget, chunkSize: number, scan: boolean) {
    this.#end = end;
    this.offset = offset;
    this.#budget = budget;
    this.#chunkSize = chunkSize;
    this.#scan = scan;
  }
  async next(): Promise<number | undefined> {
    if (this.offset === this.#end) return undefined;
    if (this.#index === this.#bytes.length) {
      const length = Math.min(this.#chunkSize, this.#end - this.offset);
      if (this.#scan) this.#budget.decoded(length);
      this.#bytes = await this.#budget.read(this.offset, length);
      this.#index = 0;
    }
    this.offset++;
    return this.#bytes[this.#index++]!;
  }
  async line(
    maximum: number,
    wireMaximum: number,
    strict: boolean,
  ): Promise<{ start: number; length: number; bytes: Uint8Array; crlf: boolean; tailWhitespace: boolean }> {
    const start = this.offset;
    const bytes: number[] = [];
    let previous = -1;
    // Beyond retained boundary lookahead, only a scalar is needed to distinguish
    // real transport padding from an arbitrary long binary payload line.
    let discardedNonWhitespace = 0;
    while (true) {
      assertAtMost(this.offset - start + 1, wireMaximum, "MIME header/metadata bytes");
      const byte = await this.next();
      if (byte === undefined) {
        return {
          start,
          length: this.offset - start,
          bytes: new Uint8Array(bytes),
          crlf: false,
          tailWhitespace: discardedNonWhitespace === 0,
        };
      }
      if (previous === 13 && byte === 10) {
        const length = this.offset - start - 2;
        if (bytes.length > length) bytes.length = length;
        if (length + 1 > maximum) discardedNonWhitespace--; // Delimiter CR is not body padding.
        return {
          start,
          length,
          bytes: new Uint8Array(bytes),
          crlf: true,
          tailWhitespace: discardedNonWhitespace === 0,
        };
      }
      const length = this.offset - start;
      if (strict && byte !== 13) assertAtMost(length, maximum, "MIME physical header line");
      if (bytes.length < maximum) bytes.push(byte);
      else if (byte !== 32 && byte !== 9) discardedNonWhitespace++;
      previous = byte;
    }
  }
}

/** Incremental strict transfer decoding; yielded chunks and decoder carry remain bounded. */
async function* decodePart(
  entry: MimeEntryType,
  budget: FormatBudget,
  chunkSize: number,
  outputMaximum: number,
): AsyncGenerator<Uint8Array> {
  const cursor = new MimeCursor(entry.offset + entry.size, entry.offset, budget, chunkSize, false);
  let output: number[] = [];
  const push = (byte: number) => {
    budget.decoded(1);
    output.push(byte);
  };
  if (["7bit", "8bit", "binary"].includes(entry.encoding)) {
    let byte: number | undefined;
    while ((byte = await cursor.next()) !== undefined) {
      if (entry.encoding === "7bit" && byte > 127) throw invalid("Non-ASCII byte in 7bit MIME transfer encoding.");
      push(byte);
      if (output.length >= outputMaximum) {
        yield new Uint8Array(output);
        output = [];
      }
    }
  } else if (entry.encoding === "base64") {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let quartet: number[] = [];
    let ended = false;
    let byte: number | undefined;
    while ((byte = await cursor.next()) !== undefined) {
      if (byte === 32 || byte === 9 || byte === 13 || byte === 10) continue;
      const digit = byte === 61 ? 64 : alphabet.indexOf(String.fromCharCode(byte));
      if (digit < 0 || ended) throw invalid("Invalid strict MIME Base64 alphabet or suffix.");
      quartet.push(digit);
      if (quartet.length === 4) {
        const [a, b, c, d] = quartet as [number, number, number, number];
        if (
          a === 64 || b === 64 || (c === 64 && d !== 64) || (c === 64 && (b & 15) !== 0) ||
          (d === 64 && c !== 64 && (c & 3) !== 0)
        ) throw invalid("Invalid MIME Base64 padding or unused bits.");
        push((a << 2) | (b >> 4));
        if (c !== 64) push(((b & 15) << 4) | (c >> 2));
        if (d !== 64) push(((c & 3) << 6) | d);
        ended = c === 64 || d === 64;
        quartet = [];
        if (output.length >= outputMaximum) {
          yield new Uint8Array(output);
          output = [];
        }
      }
    }
    if (quartet.length) throw invalid("Incomplete MIME Base64 quantum.");
  } else {
    let byte: number | undefined;
    let whitespace: number[] = [];
    let line = 0;
    while ((byte = await cursor.next()) !== undefined) {
      if (byte !== 13) assertAtMost(++line, 76, "Quoted-printable encoded line");
      if (byte === 32 || byte === 9) {
        whitespace.push(byte);
        continue;
      }
      if (byte === 13) {
        if (await cursor.next() !== 10) throw invalid("Quoted-printable requires CRLF line breaks.");
        whitespace = [];
        line = 0;
        push(13);
        push(10);
      } else {
        for (const space of whitespace) push(space);
        whitespace = [];
        if (byte === 61) {
          const a = await cursor.next();
          const b = await cursor.next();
          if (a === 13 && b === 10) line = 0;
          else {
            assertAtMost(line += 2, 76, "Quoted-printable encoded line");
            const pair = String.fromCharCode(a ?? 0, b ?? 0);
            if (!/^[0-9A-F]{2}$/.test(pair)) throw invalid("Invalid strict quoted-printable escape.");
            push(parseInt(pair, 16));
          }
        } else {
          if (byte < 33 || byte > 126) throw invalid("Invalid quoted-printable literal byte.");
          push(byte);
        }
      }
      if (output.length >= outputMaximum) {
        yield new Uint8Array(output);
        output = [];
      }
    }
    // Literal trailing whitespace is transport padding and is not decoded data.
  }
  if (output.length) yield new Uint8Array(output);
}

export type {
  MimeArchive,
  MimeEntryType,
  MimeFieldType,
  MimeOpenOptionsType,
  MimePrefixOptionsType,
  MimeReadOptionsType,
  MimeReadType,
} from "./types.ts";
