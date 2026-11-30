/**
 * The compressed CDXJ index of a WACZ: `indexes/index.cdx.gz` and `indexes/index.idx`.
 *
 * A plain `index.cdxj` must be read whole before a reader can search it. For a
 * large crawl that is many megabytes over HTTP. The compressed form, which
 * pywb calls ZipNum, splits the sorted CDXJ lines into blocks, gzips each block
 * as its own gzip member and joins the members into `index.cdx.gz`. A small
 * secondary index, `index.idx`, lists the first key of each block and where
 * the block lies. A reader binary-searches `index.idx`, then reads and inflates
 * only the one or two blocks that can hold the URL.
 *
 * ```text
 * index.idx                                           index.cdx.gz (STORED in the ZIP)
 * !meta 0 {"format":"cdxj-gzip-1.0",...}              ┌──────────────────────────┐
 * com,a)/ 20261124… {"offset":0,"length":812,…}  ───► │ gzip member: lines 1-256 │
 * com,m)/x 20261124… {"offset":812,"length":790,…} ─► │ gzip member: lines 257-… │
 *                                                     └──────────────────────────┘
 * ```
 *
 * The layout matches what Browsertrix Crawler writes and ReplayWeb.page reads:
 * the `!meta` line names the format `cdxj-gzip-1.0` and the data file, and each
 * block line carries `offset`, `length`, `digest` (`sha256:<hex>` of the
 * compressed member) and `filename`.
 *
 * @module
 */
import { Sha256 } from "../../hash.ts";
import { FormatError, invalid } from "../../format/error.ts";
import { hex } from "../../bytes.ts";

/**
 * The `format` value that {@link createZipnum} writes on the `!meta` line of `index.idx`: `cdxj-gzip-1.0`.
 */
export const ZIPNUM_FORMAT = "cdxj-gzip-1.0";

/** CDXJ lines per gzip block when the caller does not choose. Browsertrix Crawler uses the same number. */
export const ZIPNUM_BLOCK_LINES = 256;

/**
 * CDXJ text size from which `indexFormat: "auto"` writes the compressed form.
 * Below it, one plain file is small enough to read whole. Browsertrix Crawler
 * uses the same threshold.
 */
export const ZIPNUM_MIN_BYTES = 50_000;

/** One line of `index.idx` after the `!meta` line: where one gzip block lies. */
export interface ZipnumBlockType {
  /** The first CDXJ line's key and timestamp, such as `com,example)/ 20261124100000`. */
  readonly key: string;
  /** Offset of the gzip member in the data file. */
  readonly offset: number;
  /** Length of the gzip member in bytes. */
  readonly length: number;
  /** `sha256:<hex>` of the compressed member, when the index names one. */
  readonly digest?: string;
  /** Data file name under `indexes/`, such as `index.cdx.gz`. */
  readonly filename: string;
}

/**
 * A parsed `index.idx`: the data file name and the blocks, in key order. A lookup finds the block whose key range
 * holds the URL and reads only that gzip member.
 */
export interface ZipnumIndexType {
  /** Data file named by the `!meta` line. Each block may name its own file too. */
  readonly filename: string;
  /** Blocks in file order, which is also key order. */
  readonly blocks: readonly ZipnumBlockType[];
}

/** The two files of a compressed index, ready to place under `indexes/`. */
export interface ZipnumFilesType {
  /** `index.cdx.gz`: the gzip members, joined. STORE it in the ZIP, because it is already compressed. */
  readonly data: Uint8Array;
  /** `index.idx` text. */
  readonly index: string;
  /** The block lines of `index`, parsed. */
  readonly blocks: readonly ZipnumBlockType[];
}

/**
 * Options for {@link createZipnum}. `blockLines` trades index size against read size: fewer lines per block mean
 * more `index.idx` lines and smaller reads per lookup.
 */
export interface ZipnumOptionsType {
  /** CDXJ lines per gzip block. Default {@link ZIPNUM_BLOCK_LINES}. Fewer lines mean smaller reads per lookup. */
  readonly blockLines?: number;
  /** Data file name written into `index.idx`. Default `index.cdx.gz`. */
  readonly filename?: string;
}

/** One UTF-8 encoder for the whole module. */
const encoder = new TextEncoder();

/** Returns `sha256:<hex>` of the bytes, the digest form `index.idx` uses. */
export function getBlockDigest(bytes: Uint8Array): string {
  const hash = new Sha256();
  hash.update(bytes);
  return `sha256:${hex(hash.digest())}`;
}

/** Returns the key and timestamp of a CDXJ line: everything before ` {`. */
export function getLineKey(line: string): string {
  const end = line.indexOf(" {");
  return end < 0 ? line : line.slice(0, end);
}

/** Compresses bytes into one gzip member through the platform `CompressionStream`. */
async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

/**
 * Inflates one gzip block through the platform `DecompressionStream`.
 *
 * Stops with `budget-exceeded` once the output passes `maxBytes`, so a small
 * block cannot inflate into a large allocation.
 */
export async function gunzipBlock(bytes: Uint8Array, maxBytes: number): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.length;
      if (total > maxBytes) throw new FormatError("budget-exceeded", `A CDXJ block inflates past ${maxBytes} bytes.`);
      parts.push(next.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const result = new Uint8Array(total);
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}

/**
 * Builds the compressed index for sorted CDXJ text.
 *
 * The lines must already be sorted, as `createCdxj` returns them, because a
 * reader trusts each block's first key to bound the keys inside it. Empty
 * lines are dropped. An empty index gives an empty data file and an
 * `index.idx` with only the `!meta` line.
 *
 * @example Write both files for a WACZ by hand.
 * ```ts
 * import { createCdxj } from "@okikio/opfs/archive/wacz";
 * import { createZipnum } from "@okikio/opfs/archive/wacz/zipnum";
 *
 * const zipnum = await createZipnum(createCdxj(records), { blockLines: 256 });
 * // indexes/index.cdx.gz ← zipnum.data   (STORED)
 * // indexes/index.idx    ← zipnum.index  (DEFLATED is fine)
 * ```
 *
 * `createWaczStream` calls this for you with `indexFormat: "zipnum"`.
 */
export async function createZipnum(cdxj: string, options: ZipnumOptionsType = {}): Promise<ZipnumFilesType> {
  const blockLines = options.blockLines ?? ZIPNUM_BLOCK_LINES;
  if (!Number.isSafeInteger(blockLines) || blockLines < 1) {
    throw new RangeError("blockLines must be a positive integer.");
  }
  const filename = options.filename ?? "index.cdx.gz";
  if (filename === "" || filename.includes("/")) {
    throw new TypeError("The index data file name must be one path segment.");
  }
  const lines = cdxj.split("\n").filter((line) => line.trim() !== "");
  const members: Uint8Array[] = [];
  const blocks: ZipnumBlockType[] = [];
  let offset = 0;
  for (let start = 0; start < lines.length; start += blockLines) {
    const part = lines.slice(start, start + blockLines);
    const member = await gzip(encoder.encode(`${part.join("\n")}\n`));
    blocks.push(
      Object.freeze({
        key: getLineKey(part[0]!),
        offset,
        length: member.length,
        digest: getBlockDigest(member),
        filename,
      }),
    );
    members.push(member);
    offset += member.length;
  }
  const data = new Uint8Array(offset);
  let at = 0;
  for (const member of members) {
    data.set(member, at);
    at += member.length;
  }
  const text = [
    `!meta 0 ${JSON.stringify({ format: ZIPNUM_FORMAT, filename })}`,
    ...blocks.map((block) =>
      `${block.key} ${
        JSON.stringify({ offset: block.offset, length: block.length, digest: block.digest, filename: block.filename })
      }`
    ),
  ];
  return Object.freeze({ data, index: `${text.join("\n")}\n`, blocks: Object.freeze(blocks) });
}

/** Reads a non-negative safe integer from a JSON number or decimal string. */
function toCount(value: unknown, label: string, line: number): number {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < 0) {
    throw invalid(`index.idx line ${line}: ${label} must be a non-negative integer.`);
  }
  return number;
}

/**
 * Parses `index.idx` text.
 *
 * Accepts the `cdxj-gzip-1.0` layout: an optional `!meta 0 {...}` first line,
 * then `<key> <timestamp> {json}` lines. A block without its own `filename`
 * uses the one from `!meta`. Throws `invalid-archive` when the format is not
 * `cdxj-gzip-1.0` or a line cannot locate a block.
 */
export function parseZipnum(text: string): ZipnumIndexType {
  let filename = "index.cdx.gz";
  const blocks: ZipnumBlockType[] = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const brace = line.indexOf(" {");
    if (brace < 0) throw invalid(`index.idx line ${index + 1} has no JSON.`);
    let value: unknown;
    try {
      value = JSON.parse(line.slice(brace + 1));
    } catch {
      throw invalid(`index.idx line ${index + 1} has invalid JSON.`);
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw invalid(`index.idx line ${index + 1} JSON must be an object.`);
    }
    const json = value as Record<string, unknown>;
    if (line.startsWith("!meta")) {
      if (json.format !== ZIPNUM_FORMAT) {
        throw invalid(`index.idx format ${String(json.format)} is not ${ZIPNUM_FORMAT}.`);
      }
      if (typeof json.filename === "string") filename = json.filename;
      continue;
    }
    blocks.push(Object.freeze({
      key: line.slice(0, brace),
      offset: toCount(json.offset, "offset", index + 1),
      length: toCount(json.length, "length", index + 1),
      ...(typeof json.digest === "string" ? { digest: json.digest } : {}),
      filename: typeof json.filename === "string" ? json.filename : filename,
    }));
  }
  return Object.freeze({ filename, blocks: Object.freeze(blocks) });
}

/**
 * Returns the blocks that can hold CDXJ lines for one SURT key.
 *
 * Lines for a key `K` all start with `K ` and sit next to each other in sort
 * order. They begin in the last block whose first key sorts before `K `, and
 * end before the first block whose first key sorts at or after `K!`; `!` is
 * the next character after the space, so every `K ...` line sorts before it.
 * The search is a binary search over the block keys, so a lookup reads
 * `O(log blocks)` index lines and usually one block.
 */
export function findBlocks(blocks: readonly ZipnumBlockType[], key: string): readonly ZipnumBlockType[] {
  const start = `${key} `;
  const stop = `${key}!`;
  // The first block whose key is at or after `start`.
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (blocks[middle]!.key < start) low = middle + 1;
    else high = middle;
  }
  // Matching lines can begin in the block before it, which starts earlier.
  const first = Math.max(0, low - 1);
  let last = low;
  while (last < blocks.length && blocks[last]!.key < stop) last++;
  return blocks.slice(first, last);
}
