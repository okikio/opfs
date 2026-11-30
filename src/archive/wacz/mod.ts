/**
 * Open WACZ files: a ZIP of WARC files, CDXJ indexes, a page list and a
 * `datapackage.json` manifest (WACZ 1.1.1).
 *
 * | Module        | Owns                                                                      |
 * | ------------- | ------------------------------------------------------------------------- |
 * | `mod.ts`      | `openWacz`: pages, indexes, URL lookup, WARC access, `verify`             |
 * | `manifest.ts` | `datapackage.json` types and schemas, and the size and sha256 checks     |
 * | `cdxj.ts`     | CDXJ lines and SURT keys                                                  |
 * | `zipnum.ts`   | The compressed index: `index.cdx.gz` and `index.idx` (`archive/wacz/zipnum`) |
 * | `verify.ts`   | Replay and compressed-index checks (`archive/wacz/_verify`)               |
 * | `digest.ts`   | WARC block and payload digest checks (`archive/wacz/_digest`)             |
 * | `write.ts`    | `createWaczStream`, the writer (`archive/wacz/write`)                     |
 *
 * ```text
 * example.wacz (ZIP)
 * ├── archive/data.warc.gz         STORED, so records can be read by offset
 * ├── indexes/index.cdxj           url, timestamp → filename, offset, length
 * │   (or index.cdx.gz + index.idx  the same lines in gzip blocks, for large crawls)
 * ├── pages/pages.jsonl            pages to show first
 * ├── datapackage.json             every file's size and sha256
 * └── datapackage-digest.json      sha256 of datapackage.json
 * ```
 *
 * @module
 */
import { z } from "zod";
import { type ByteSourceType, createByteSource } from "../../source.ts";
import { ArchiveBudget } from "../../format/budget.ts";
import { ArchiveError, invalid, unsupported } from "../../format/error.ts";
import { openZip } from "../zip/mod.ts";
import type { ZipArchiveType, ZipEntryType } from "../zip/types.ts";
import { openWarc as openWarcFile, type WarcArchiveType, type WarcOpenOptionsType } from "../warc/mod.ts";
import { scanMember } from "../warc/gzip.ts";
import { type CdxjRecordType, getSurt, parseCdxj } from "./cdxj.ts";
import { checkManifest, WaczPackageSchema } from "./manifest.ts";
import type {
  WaczArchiveType,
  WaczOpenOptionsType,
  WaczPageType,
  WaczVerificationType,
  WaczVerifyOptionsType,
} from "./types.ts";
import { checkReplay, checkZipnum } from "./verify.ts";
import { findBlocks, getBlockDigest, gunzipBlock, parseZipnum, type ZipnumIndexType } from "./zipnum.ts";
import { openWaczIndex, type WaczIndexType, type WaczOptionsType } from "./indexed.ts";
export type {
  ArchiveLedgerType,
  ArchiveLimitsType,
  ArchiveWorkType,
  ByteSourceType,
  SourceReadOptionsType,
  WaczIndexType,
  WaczOptionsType,
  WarcArchiveType,
  WarcEntryType,
  WarcFieldType,
  WarcReadOptionsType,
  WarcReadType,
  WarcVerificationType,
  WarcVerifyOptionsType,
} from "./indexed.ts";
export { createCdxj, getSurt, getTimestamp, parseCdxj } from "./cdxj.ts";
export type { CdxjInputType, CdxjLimitsType, CdxjRecordType } from "./cdxj.ts";
export { WaczDigestSchema, WaczPackageSchema, WaczResourceSchema } from "./manifest.ts";
export type {
  DigestOptionsType,
  WaczArchiveType,
  WaczOpenOptionsType,
  WaczPackageType,
  WaczPageType,
  WaczResourceType,
  WaczVerificationType,
  WaczVerifyOptionsType,
} from "./types.ts";

/** Zod schema for one page line. */
export const WaczPageSchema: z.ZodType<WaczPageType> = z.object({
  url: z.string(),
  ts: z.string(),
}).passthrough() as z.ZodType<WaczPageType>;

/**
 * A byte source over one STORED ZIP member.
 *
 * Every read goes through `zip.read`, so the WACZ's opening limits and signal
 * cover it. Only STORED members are addressable by offset without decoding.
 */
function toSource(zip: ZipArchiveType, entry: ZipEntryType): ByteSourceType {
  return {
    size: entry.size,
    ...(zip.source.stability === "unverified" ? {} : { stability: zip.source.stability }),
    ...(zip.source.identity === undefined ? {} : { identity: `${zip.source.identity}#${entry.name}` }),
    read: async (offset, length) => (await zip.read(entry.id, { offset, length })).bytes,
  };
}

/** Decodes a gzip file that may hold several members, as ZipNum `.cdx.gz` files do. */
async function gunzip(source: ByteSourceType, maximum: number): Promise<Uint8Array> {
  const budget = new ArchiveBudget(source, { maxDecodedBytes: maximum * 2, maxSourceBytes: source.size * 4 + 1024 });
  const parts: Uint8Array[] = [];
  let total = 0;
  let start = 0;
  while (start < source.size) {
    const found = await scanMember(budget, source.size, start, maximum - total + 1);
    if (found === undefined) throw invalid("Gzip index member is truncated or corrupt.");
    total += found.member.size;
    if (total > maximum) throw unsupported(`Index text exceeds ${maximum} bytes.`);
    parts.push(found.member.bytes);
    start = found.end;
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

/**
 * Opens a WACZ file.
 *
 * Reads the ZIP directory and `datapackage.json`. Pages, indexes and WARC
 * records are read only when you ask. Because WARC files inside a WACZ are
 * STORED, `openWarc(name).read(id)` reads one record without reading the rest
 * of the file, so this works over HTTP range reads too.
 *
 * The opening limits bound all later reads through this WACZ. Raise
 * `maxSourceBytes`, `maxDecodedBytes` and `maxRequests` for large collections.
 *
 * @example Find a capture and read its HTTP response.
 * ```ts
 * import { createBlobSource } from "@okikio/opfs/source";
 * import { openWacz } from "@okikio/opfs/archive/wacz";
 *
 * const wacz = await openWacz(createBlobSource(file));
 * const hit = (await wacz.readIndex()).find((record) => record.url === "https://example.com/");
 * if (hit) {
 *   const warc = await wacz.openWarc(hit.filename);
 *   const entry = warc.entries.find((entry) => entry.offset === hit.offset)!;
 *   const response = await warc.read(entry.id);
 * }
 * ```
 */
export function openWacz(source: ByteSourceType, options?: WaczOpenOptionsType): Promise<WaczArchiveType>;
/** Opens a single plain CDXJ index for range reads of individual captures. */
export function openWacz(source: ByteSourceType, indexPath: string, options?: WaczOptionsType): Promise<WaczIndexType>;
export function openWacz(
  source: ByteSourceType,
  selection: WaczOpenOptionsType | string = {},
  options: WaczOptionsType = {},
): Promise<WaczArchiveType | WaczIndexType> {
  if (typeof selection === "string") return openWaczIndex(source, selection, options);
  return openPackage(source, selection);
}

/** Opens the archive-wide view, sharing its ZIP reader across page, index and verification operations. */
async function openPackage(source: ByteSourceType, options: WaczOpenOptionsType): Promise<WaczArchiveType> {
  const maxText = options.maxTextBytes ?? 16 * 1024 * 1024;
  const zip = await openZip(source, options);
  const files = zip.entries.filter((entry) => !entry.directory);
  const find = (name: string): ZipEntryType | undefined => files.find((entry) => entry.name === name);
  async function readText(entry: ZipEntryType): Promise<string> {
    if (entry.size > maxText) throw unsupported(`${entry.name} exceeds ${maxText} bytes.`);
    const bytes = (await zip.read(entry.id)).bytes;
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw invalid(`${entry.name} is not valid UTF-8.`);
    }
  }
  const manifest = find("datapackage.json");
  if (manifest === undefined) throw invalid("WACZ has no datapackage.json.");
  const manifestText = await readText(manifest);
  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestText);
  } catch {
    throw invalid("datapackage.json is not valid JSON.");
  }
  const checked = WaczPackageSchema.safeParse(parsed);
  if (!checked.success) throw invalid(`datapackage.json is not a WACZ data package: ${checked.error.message}`);
  const pkg = Object.freeze(checked.data);
  if (!/^1\./.test(pkg.wacz_version)) throw unsupported(`WACZ version ${pkg.wacz_version} is not supported.`);
  const warcs = Object.freeze(
    files.filter((entry) => entry.name.startsWith("archive/") && !entry.name.slice(8).includes("/"))
      .map((entry) => entry.name.slice(8)),
  );

  /** Reads and parses one CDXJ file, plain or gzip. */
  async function readCdxjFile(entry: ZipEntryType): Promise<CdxjRecordType[]> {
    if (!entry.name.endsWith(".gz")) return parseCdxj(await readText(entry));
    // A STORED file is decoded by range. A deflated one is read whole first.
    const input = entry.method === 0 ? toSource(zip, entry) : createByteSource((await zip.read(entry.id)).bytes);
    return parseCdxj(new TextDecoder().decode(await gunzip(input, maxText)));
  }
  /** Reads a byte range of a file. A DEFLATED file decodes from its start, so it is read whole and sliced. */
  async function readRange(entry: ZipEntryType, offset: number, length: number): Promise<Uint8Array> {
    if (entry.method === 0) return (await zip.read(entry.id, { offset, length })).bytes;
    return (await zip.read(entry.id)).bytes.slice(offset, offset + length);
  }
  /** Every `indexes/*.idx`, parsed, and the data files they name. */
  async function readCompressed(): Promise<{ indexes: ZipnumIndexType[]; data: Set<string> }> {
    const indexes: ZipnumIndexType[] = [];
    const data = new Set<string>();
    for (const entry of files) {
      if (!entry.name.startsWith("indexes/") || !entry.name.endsWith(".idx")) continue;
      const index = parseZipnum(await readText(entry));
      indexes.push(index);
      data.add(index.filename);
      for (const block of index.blocks) data.add(block.filename);
    }
    return { indexes, data };
  }
  // Lookups read the `.idx` files and the plain CDXJ files once, on first use.
  let compressed: Promise<{ indexes: ZipnumIndexType[]; data: Set<string> }> | undefined;
  let plain: Promise<CdxjRecordType[]> | undefined;

  const archive: WaczArchiveType = Object.freeze({
    zip,
    package: pkg,
    warcs,
    async readPages(name = "pages.jsonl"): Promise<WaczPageType[]> {
      if (name.includes("/")) throw new RangeError("Page file name must not contain a slash.");
      const entry = find(`pages/${name}`);
      if (entry === undefined) throw invalid(`WACZ has no pages/${name}.`);
      const pages: WaczPageType[] = [];
      for (const [index, line] of (await readText(entry)).split("\n").entries()) {
        if (line.trim() === "") continue;
        let value: unknown;
        try {
          value = JSON.parse(line);
        } catch {
          throw invalid(`pages/${name} line ${index + 1} is not valid JSON.`);
        }
        // The first line is a header such as {"format":"json-pages-1.0",...}.
        if (index === 0 && typeof value === "object" && value !== null && "format" in value) continue;
        const page = WaczPageSchema.safeParse(value);
        if (!page.success) throw invalid(`pages/${name} line ${index + 1} needs url and ts.`);
        pages.push(Object.freeze(page.data));
      }
      return pages;
    },
    async readIndex(): Promise<CdxjRecordType[]> {
      const records: CdxjRecordType[] = [];
      for (const entry of files) {
        if (!entry.name.startsWith("indexes/")) continue;
        if (/\.(cdxj?|cdxj?\.gz)$/.test(entry.name) === false) continue;
        records.push(...await readCdxjFile(entry));
      }
      return records;
    },
    async getRecords(url: string): Promise<CdxjRecordType[]> {
      const key = getSurt(url);
      const found: CdxjRecordType[] = [];
      const { indexes, data } = await (compressed ??= readCompressed());
      for (const index of indexes) {
        for (const block of findBlocks(index.blocks, key)) {
          const entry = find(`indexes/${block.filename}`);
          if (entry === undefined) {
            throw invalid(`An index.idx block names indexes/${block.filename}, which is not in the WACZ.`);
          }
          if (block.offset + block.length > entry.size) throw invalid(`An index.idx block lies outside ${entry.name}.`);
          const bytes = await readRange(entry, block.offset, block.length);
          if (block.digest !== undefined && getBlockDigest(bytes) !== block.digest.toLowerCase()) {
            throw new ArchiveError("checksum-mismatch", `An index.idx block digest does not match ${entry.name}.`);
          }
          const text = new TextDecoder().decode(await gunzipBlock(bytes, maxText));
          for (const record of parseCdxj(text)) if (record.key === key) found.push(record);
        }
      }
      plain ??= (async () => {
        const records: CdxjRecordType[] = [];
        for (const entry of files) {
          const name = entry.name.slice("indexes/".length);
          if (!entry.name.startsWith("indexes/") || data.has(name) || !/\.(cdxj?|cdxj?\.gz)$/.test(name)) continue;
          records.push(...await readCdxjFile(entry));
        }
        return records;
      })();
      for (const record of await plain) if (record.key === key) found.push(record);
      return found.sort((a, b) => a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0);
    },
    async openWarc(filename: string, warcOptions: WarcOpenOptionsType = {}): Promise<WarcArchiveType> {
      const entry = find(`archive/${filename}`);
      if (entry === undefined) throw invalid(`WACZ has no archive/${filename}.`);
      if (entry.method !== 0 || entry.encrypted) {
        throw unsupported(
          `archive/${filename} is compressed or encrypted in the ZIP; WACZ requires STORED WARC files.`,
        );
      }
      return await openWarcFile(toSource(zip, entry), warcOptions);
    },
    async verify(verifyOptions: WaczVerifyOptionsType = {}): Promise<WaczVerificationType> {
      const errors: string[] = [];
      const missing: string[] = [];
      const count = await checkManifest({ zip, files, text: manifestText, package: pkg, readText }, errors);
      if (warcs.length === 0) missing.push("archive/");
      if (!files.some((entry) => entry.name.startsWith("indexes/"))) missing.push("indexes/");
      if (find("pages/pages.jsonl") === undefined) missing.push("pages/pages.jsonl");
      const replay = await checkReplay(
        {
          readIndex: () => archive.readIndex(),
          readPages: () => archive.readPages(),
          openWarc: (filename) => archive.openWarc(filename),
          getWarc: (filename) => find(`archive/${filename}`),
        },
        errors,
        verifyOptions.digests,
      );
      let blocks = 0;
      for (const entry of files) {
        if (!entry.name.startsWith("indexes/") || !entry.name.endsWith(".idx")) continue;
        let text: string;
        try {
          text = await readText(entry);
        } catch (cause) {
          errors.push(`${entry.name} could not be read: ${(cause as Error).message}`);
          continue;
        }
        blocks += await checkZipnum({
          name: entry.name,
          text,
          getData: (filename) => find(`indexes/${filename}`),
          readData: async (filename, offset, length) => await readRange(find(`indexes/${filename}`)!, offset, length),
          maxBytes: maxText,
        }, errors);
      }
      return Object.freeze({
        valid: errors.length === 0 && missing.length === 0,
        errors: Object.freeze(errors),
        missing: Object.freeze(missing),
        checked: count,
        records: replay.records,
        blocks,
        digests: replay.digests,
      });
    },
  });
  return archive;
}
