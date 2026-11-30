/**
 * Replay checks for a WACZ: does the index point at the records it claims?
 * Also the compressed-index check, {@link checkZipnum}.
 *
 * Hashes prove the files did not change. They do not prove a replay tool will
 * find anything: a CDXJ line can name the wrong offset, a page can have no
 * capture, and a status can disagree with the record. {@link checkReplay}
 * follows every CDXJ line into its WARC and checks what it finds there.
 *
 * ```text
 * CDXJ line ──► archive/<filename>  STORED? range inside the file? coordinates unique?
 *           └─► WARC record at offset  starts there? same length? response, resource or revisit?
 *                                      WARC-Target-URI = url? status, mime and digest agree?
 *                         (with digests) WARC-Block-Digest and WARC-Payload-Digest match the bytes?
 * pages.jsonl ──► every page url has a replayable CDXJ line; page ids are unique
 * index.idx ──► index.cdx.gz  STORED? blocks contiguous? digests? first keys? sorted?
 * ```
 *
 * @module
 */
import { parseHead } from "../warc/http.ts";
import { checkBlockDigest, checkPayloadDigest, type DigestOptionsType, getField, normalizeDigest } from "./digest.ts";
import type { WarcArchive, WarcEntryType } from "../warc/mod.ts";
import type { CdxjRecordType } from "./cdxj.ts";
import type { WaczPageType } from "./types.ts";
import { getBlockDigest, getLineKey, gunzipBlock, parseZipnum, type ZipnumIndexType } from "./zipnum.ts";

/** What {@link checkReplay} needs from an opened WACZ. */
export interface ReplaySource {
  /** Every CDXJ record under `indexes/`. */
  readIndex(): Promise<CdxjRecordType[]>;
  /** The lines of `pages/pages.jsonl`. */
  readPages(): Promise<WaczPageType[]>;
  /** Opens `archive/<filename>` as a WARC. */
  openWarc(filename: string): Promise<WarcArchive>;
  /** The ZIP entry for `archive/<filename>`, or `undefined` when there is none. */
  getWarc(filename: string): { readonly method: number; readonly size: number } | undefined;
}

/**
 * What {@link checkReplay} counted: index lines whose WARC record matched, and records whose digests were hashed
 * and matched.
 */
export interface ReplayResultType {
  /** CDXJ lines that passed every check. */
  readonly records: number;
  /** Records whose WARC digests were hashed and matched. Zero without `digests`. */
  readonly digests: number;
}

/** Record types a replay tool can serve for a URL. */
const replayable = new Set(["response", "resource", "revisit"]);

/** Bytes read from the start of an HTTP block to find its status line and `Content-Type`. */
const HEAD_BYTES = 64 * 1024;

/** Drops parameters and case from a media type, so `text/html; charset=utf-8` matches `text/html`. */
function getMediaType(value: string): string {
  return value.split(";")[0]!.trim().toLowerCase();
}

/**
 * Follows every CDXJ line into its WARC and checks the replay relationships.
 *
 * Each failure is one sentence in `errors`. Returns the number of CDXJ lines
 * that passed every check. The checks are:
 *
 * - the WARC file the line names exists under `archive/` and is STORED;
 * - `offset + length` lies inside that file, and no two lines share coordinates;
 * - a WARC record starts at `offset` and uses exactly `length` bytes;
 * - that record is a `response`, `resource` or `revisit` whose `WARC-Target-URI` is the line's `url`;
 * - the line's `status` and `mime`, when present, match the record's HTTP head
 *   (or, for a `resource`, its `Content-Type`);
 * - the line's `digest`, when present, matches the record's `WARC-Payload-Digest`;
 * - every page in `pages/pages.jsonl` has a line for its `url`.
 *
 * With `digests`, each record that passed those checks is also hashed: its
 * `WARC-Block-Digest` and, for an HTTP `response`, its `WARC-Payload-Digest`
 * must match its bytes. See `./digest.ts` for what is not hashed.
 *
 * Each WARC file is indexed once, however many lines point into it. Reading an
 * HTTP head reads at most 64 KiB of the record's block.
 */
export async function checkReplay(
  source: ReplaySource,
  errors: string[],
  digests?: DigestOptionsType,
): Promise<ReplayResultType> {
  let records: CdxjRecordType[];
  try {
    records = await source.readIndex();
  } catch (cause) {
    errors.push(`The CDXJ index could not be read: ${(cause as Error).message}`);
    return { records: 0, digests: 0 };
  }
  const warcs = new Map<string, Promise<{ warc: WarcArchive; byOffset: Map<number, WarcEntryType> } | undefined>>();
  const openFile = (filename: string) => {
    let pending = warcs.get(filename);
    if (pending === undefined) {
      pending = source.openWarc(filename).then(
        (warc) => ({ warc, byOffset: new Map(warc.entries.map((entry) => [entry.offset, entry])) }),
        (cause: unknown) => {
          errors.push(`archive/${filename} could not be read as a WARC: ${(cause as Error).message}`);
          return undefined;
        },
      );
      warcs.set(filename, pending);
    }
    return pending;
  };
  const coordinates = new Set<string>();
  const urls = new Set<string>();
  let passed = 0;
  let hashed = 0;
  for (const record of records) {
    const at = `${record.filename}:${record.offset}+${record.length}`;
    const before = errors.length;
    const file = source.getWarc(record.filename);
    if (file === undefined) {
      errors.push(`CDXJ line for ${record.url} names archive/${record.filename}, which is not in the WACZ.`);
      continue;
    }
    if (file.method !== 0) {
      errors.push(`archive/${record.filename} is compressed in the ZIP, so CDXJ offsets into it are not byte ranges.`);
      continue;
    }
    if (record.length === 0 || record.offset + record.length > file.size) {
      errors.push(`CDXJ range ${at} lies outside archive/${record.filename}.`);
      continue;
    }
    const key = `${record.filename}\0${record.offset}\0${record.length}`;
    if (coordinates.has(key)) errors.push(`Two CDXJ lines point at ${at}.`);
    coordinates.add(key);
    const opened = await openFile(record.filename);
    if (opened === undefined) continue;
    const entry = opened.byOffset.get(record.offset);
    if (entry === undefined) {
      errors.push(`No WARC record starts at ${at}.`);
      continue;
    }
    if (entry.length !== record.length) {
      errors.push(`The WARC record at ${at} uses ${entry.length} bytes, not ${record.length}.`);
    }
    if (!replayable.has(entry.type)) {
      errors.push(`CDXJ line for ${record.url} points at a ${entry.type} record at ${at}, which cannot be replayed.`);
    }
    const target = getField(entry, "WARC-Target-URI");
    if (target !== record.url) {
      errors.push(`WARC-Target-URI at ${at} is ${target ?? "absent"}, not ${record.url}.`);
    }
    if (record.digest !== undefined) {
      const payload = getField(entry, "WARC-Payload-Digest");
      if (payload !== undefined && normalizeDigest(payload) !== normalizeDigest(record.digest)) {
        errors.push(`CDXJ digest for ${record.url} does not match WARC-Payload-Digest at ${at}.`);
      }
    }
    if ((record.status !== undefined || record.mime !== undefined) && entry.readable) {
      let status: number | undefined;
      let mime: string | undefined;
      if (entry.type === "response") {
        try {
          const head = await opened.warc.read(entry.id, { length: Math.min(entry.size, HEAD_BYTES) });
          const parsed = parseHead(head.bytes, HEAD_BYTES);
          status = parsed?.status;
          mime = parsed?.mime;
        } catch (cause) {
          errors.push(`The HTTP head at ${at} could not be read: ${(cause as Error).message}`);
        }
      } else if (entry.type === "resource") {
        const type = getField(entry, "Content-Type");
        mime = type === undefined ? undefined : getMediaType(type);
      }
      if (record.status !== undefined && status !== undefined && status !== record.status) {
        errors.push(`CDXJ status ${record.status} for ${record.url} does not match HTTP ${status} at ${at}.`);
      }
      if (record.mime !== undefined && mime !== undefined && getMediaType(record.mime) !== mime) {
        errors.push(`CDXJ mime ${record.mime} for ${record.url} does not match ${mime} at ${at}.`);
      }
    }
    if (replayable.has(entry.type)) urls.add(record.url);
    if (digests !== undefined && errors.length === before && entry.readable) {
      try {
        const block = await checkBlockDigest(opened.warc, entry, digests);
        const payload = await checkPayloadDigest(opened.warc, entry, digests);
        if (block === "failed") errors.push(`WARC-Block-Digest at ${at} does not match the record's block.`);
        if (payload === "failed") errors.push(`WARC-Payload-Digest at ${at} does not match the HTTP body.`);
        if (block !== "failed" && payload !== "failed" && (block === "matched" || payload === "matched")) hashed++;
      } catch (cause) {
        errors.push(`The record at ${at} could not be hashed: ${(cause as Error).message}`);
      }
    }
    if (errors.length === before) passed++;
  }
  let pages: WaczPageType[] = [];
  try {
    pages = await source.readPages();
  } catch {
    // A missing page list is reported as `missing` by the caller.
  }
  for (const page of pages) {
    if (!urls.has(page.url)) errors.push(`Page ${page.url} has no replayable CDXJ line.`);
  }
  const ids = new Set<string>();
  for (const page of pages) {
    if (page.id === undefined) continue;
    if (ids.has(page.id)) errors.push(`Two pages share the id ${page.id}.`);
    ids.add(page.id);
  }
  return { records: passed, digests: hashed };
}

/** What {@link checkZipnum} needs from an opened WACZ. */
export interface ZipnumSource {
  /** Path of the `.idx` file, for messages, such as `indexes/index.idx`. */
  readonly name: string;
  /** Text of the `.idx` file. */
  readonly text: string;
  /** The ZIP entry for `indexes/<filename>`, or `undefined` when there is none. */
  getData(filename: string): { readonly method: number; readonly size: number } | undefined;
  /** Reads a byte range of `indexes/<filename>`. */
  readData(filename: string, offset: number, length: number): Promise<Uint8Array>;
  /** Largest inflated block, the WACZ text limit. */
  readonly maxBytes: number;
}

/**
 * Checks one compressed index against its data file.
 *
 * Each failure is one sentence in `errors`. Returns the number of blocks that
 * passed every check. The checks are:
 *
 * - `index.idx` parses and names format `cdxj-gzip-1.0`;
 * - the data file exists under `indexes/` and is STORED, so blocks are byte ranges of the WACZ;
 * - the blocks follow each other with no gap or overlap and end at the end of the file;
 * - each block's `digest`, when present, matches its compressed bytes;
 * - each block inflates to sorted CDXJ lines whose first key is the block's key;
 * - each block's last line sorts before the next block's key.
 *
 * It reads every block once, so its cost is one pass over the data file.
 */
export async function checkZipnum(source: ZipnumSource, errors: string[]): Promise<number> {
  let parsed: ZipnumIndexType;
  try {
    parsed = parseZipnum(source.text);
  } catch (cause) {
    errors.push(`${source.name} could not be read: ${(cause as Error).message}`);
    return 0;
  }
  const ends = new Map<string, number>();
  let passed = 0;
  let previous: string | undefined;
  for (const [index, block] of parsed.blocks.entries()) {
    const before = errors.length;
    const at = `${source.name} block ${index + 1}`;
    const data = source.getData(block.filename);
    if (data === undefined) {
      errors.push(`${at} names indexes/${block.filename}, which is not in the WACZ.`);
      continue;
    }
    if (data.method !== 0) {
      errors.push(`indexes/${block.filename} is compressed in the ZIP, so ${source.name} offsets are not byte ranges.`);
      continue;
    }
    const expected = ends.get(block.filename) ?? 0;
    if (block.offset !== expected) errors.push(`${at} starts at ${block.offset}, not ${expected}.`);
    if (block.length === 0 || block.offset + block.length > data.size) {
      errors.push(`${at} lies outside indexes/${block.filename}.`);
      continue;
    }
    ends.set(block.filename, block.offset + block.length);
    if (previous !== undefined && block.key < previous) errors.push(`${at} key sorts before the block above it.`);
    let compressed: Uint8Array;
    let lines: string[];
    try {
      compressed = await source.readData(block.filename, block.offset, block.length);
      lines = new TextDecoder("utf-8", { fatal: true }).decode(await gunzipBlock(compressed, source.maxBytes)).split(
        "\n",
      )
        .filter((line) => line.trim() !== "");
    } catch (cause) {
      errors.push(`${at} could not be inflated: ${(cause as Error).message}`);
      continue;
    }
    if (block.digest !== undefined && getBlockDigest(compressed).toLowerCase() !== block.digest.toLowerCase()) {
      errors.push(`${at} digest does not match its bytes.`);
    }
    if (lines.length === 0 || getLineKey(lines[0]!) !== block.key) {
      errors.push(`${at} key is not the key of its first line.`);
    }
    for (let line = 1; line < lines.length; line++) {
      if (lines[line]! < lines[line - 1]!) {
        errors.push(`${at} lines are not sorted.`);
        break;
      }
    }
    const next = parsed.blocks[index + 1];
    if (next !== undefined && lines.length > 0 && getLineKey(lines.at(-1)!) > next.key) {
      errors.push(`${at} ends after the key of the next block.`);
    }
    previous = block.key;
    if (errors.length === before) passed++;
  }
  for (const [filename, end] of ends) {
    const size = source.getData(filename)?.size;
    if (size !== undefined && end !== size) {
      errors.push(`${source.name} blocks end at ${end}, but indexes/${filename} has ${size} bytes.`);
    }
  }
  return passed;
}
