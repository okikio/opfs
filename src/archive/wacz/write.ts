/**
 * Write a WACZ 1.1.1 file as a stream.
 *
 * @module
 */
import { Sha256 } from "../../hash.ts";
import { createZipStream, type ZipWriteEntryType, type ZipWriteOptionsType } from "../zip/write.ts";
import { type CdxjInputType, createCdxj } from "./cdxj.ts";
import { createZipnum, ZIPNUM_MIN_BYTES } from "./zipnum.ts";
import type { WaczPageType, WaczResourceType } from "./types.ts";
import { hex } from "../../bytes.ts";

/**
 * One file to put into a WACZ: a name, the bytes or a stream, and the size when known. WARC files are always
 * stored without compression, because CDXJ offsets point at their raw bytes; extra files are deflated unless you
 * ask for `store`.
 */
export interface WaczFileType {
  /** File name. For `warcs` this is the name under `archive/`; for `files` it is the full path. */
  readonly name: string;
  /** File bytes. A stream is read once, when the ZIP writer reaches it. */
  readonly source: Uint8Array | ReadableStream<Uint8Array>;
  /** Exact size, when known. A stream with a wrong size errors the output. */
  readonly size?: number;
  /**
   * How the ZIP stores an extra file. Defaults to `"deflate"`.
   *
   * WARC files are always STORED, so this must be absent or `"store"` for
   * them: a CDXJ offset is a byte offset into the WARC, and a reader turns it
   * into a range of the WACZ only when the WARC bytes sit in the ZIP as they are.
   * Use `"store"` for an extra file that is already compressed.
   */
  readonly compression?: "store" | "deflate";
}

/**
 * Everything that goes into one WACZ: the WARC files, the pages, the CDXJ index and any extra files. WARCs can be
 * an async iterable, so segments from `createSegments` can stream in while a crawl runs. The index is read after the
 * last WARC, so records that `onRecord` collects during the write are complete in time.
 */
export interface WaczWriteInputType {
  /**
   * WARC files for `archive/`. Names must end in `.warc` or `.warc.gz`. At least one is required.
   *
   * An async iterable is read one file at a time, so the segments from
   * `createSegments` can stream straight in while a crawl runs.
   */
  readonly warcs: readonly WaczFileType[] | AsyncIterable<WaczFileType>;
  /** Pages for `pages/pages.jsonl`. At least one is required for replay tools to show a start page. */
  readonly pages: readonly WaczPageType[];
  /**
   * The CDXJ index for `indexes/index.cdxj`: ready CDXJ text, or records that
   * `createCdxj` sorts and formats.
   *
   * The index is read after every WARC is written, so an array that an
   * `onRecord` callback fills while the WARCs stream is complete by then.
   */
  readonly index: string | Iterable<CdxjInputType>;
  /**
   * How the index is stored under `indexes/`.
   *
   * - `"cdxj"`: one plain `index.cdxj`, DEFLATED. A reader reads it whole.
   * - `"zipnum"`: `index.cdx.gz`, the sorted lines in gzip blocks, STORED, and
   *   `index.idx`, the first key of each block. A reader such as
   *   ReplayWeb.page reads `index.idx`, then only the block for a URL. See
   *   `./zipnum.ts`.
   * - `"auto"` (default): `"zipnum"` once the CDXJ text reaches
   *   `ZIPNUM_MIN_BYTES` (50,000 bytes), else `"cdxj"`, as Browsertrix Crawler
   *   decides.
   */
  readonly indexFormat?: "cdxj" | "zipnum" | "auto";
  /** CDXJ lines per gzip block in the `"zipnum"` form. Default 256. */
  readonly indexBlockLines?: number;
  /** Extra files, listed in `datapackage.json`. They must not be under `archive/`, `indexes/` or `pages/`. */
  readonly files?: readonly WaczFileType[];
  /** `title` in `datapackage.json`. */
  readonly title?: string;
  /** `description` in `datapackage.json`. */
  readonly description?: string;
  /** URL of the page a replay tool opens first. */
  readonly mainPageUrl?: string;
  /** RFC 3339 capture time of `mainPageUrl`. */
  readonly mainPageDate?: string;
  /** Defaults to `@okikio/opfs`. */
  readonly software?: string;
  /** Defaults to the time the manifest is written. */
  readonly created?: Date;
}

/** One UTF-8 encoder for the whole module. */
const encoder = new TextEncoder();

/**
 * Wraps a file so its size and sha256 are recorded as the ZIP writer reads it.
 *
 * The manifest is written after every listed file, so by then each `onDone`
 * has run. Byte sources are hashed at once; stream sources are hashed chunk by
 * chunk, so a large WARC is never held in memory.
 */
function track(
  path: string,
  file: WaczFileType,
  onDone: (resource: WaczResourceType) => void,
  compression: "store" | "deflate",
): ZipWriteEntryType {
  const hash = new Sha256();
  if (file.source instanceof Uint8Array) {
    hash.update(file.source);
    onDone({
      name: path.slice(path.lastIndexOf("/") + 1),
      path,
      hash: `sha256:${hex(hash.digest())}`,
      bytes: file.source.length,
    });
    return { name: path, source: file.source, size: file.source.length, compression };
  }
  let bytes = 0;
  const source = file.source.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        hash.update(chunk);
        bytes += chunk.length;
        controller.enqueue(chunk);
      },
      flush() {
        onDone({ name: path.slice(path.lastIndexOf("/") + 1), path, hash: `sha256:${hex(hash.digest())}`, bytes });
      },
    }),
  );
  return { name: path, source, compression, ...(file.size === undefined ? {} : { size: file.size }) };
}

/** Checks a WARC file's name and that it is not asked to be compressed again. */
function assertWarc(warc: WaczFileType): void {
  assertName(warc.name, "WARC");
  if (!/\.warc(\.gz)?$/.test(warc.name)) throw new TypeError(`WARC name must end in .warc or .warc.gz: ${warc.name}.`);
  if (warc.compression !== undefined && warc.compression !== "store") {
    throw new TypeError(`WARC files are STORED in a WACZ so CDXJ offsets stay byte ranges: ${warc.name}.`);
  }
}

/** Checks a file name segment: no slash, no dot segments, not empty. */
function assertName(name: string, label: string): void {
  if (name === "" || name.includes("/") || name === "." || name === "..") {
    throw new TypeError(`${label} name must be one path segment: ${name}.`);
  }
}

/**
 * Writes a WACZ file as a ZIP stream.
 *
 * WARC files are STORED, as WACZ requires, so readers can fetch one record by
 * range. The index, the page list, the two manifests and extra files are
 * DEFLATED unless a file asks for `"store"`; JSON and CDXJ text usually shrink
 * to a small fraction. Every file's size and sha256 go into `datapackage.json`,
 * and `datapackage-digest.json` holds the manifest's own sha256.
 *
 * Files are pulled in order: WARCs, extra files, index, pages, then the two
 * manifests. Stream sources are read once and never held whole. A large index
 * is written in the compressed form; see `indexFormat`.
 *
 * @example Stream a crawl into a WACZ, one WARC segment at a time.
 * ```ts
 * import { createResponseRecord, createSegments } from "@okikio/opfs/archive/warc/write";
 * import { createWaczStream } from "@okikio/opfs/archive/wacz/write";
 * import type { CdxjInputType } from "@okikio/opfs/archive/wacz";
 *
 * const index: CdxjInputType[] = [];
 * const warcs = createSegments(captures.map((c) => createResponseRecord(c)), {
 *   maxSegmentBytes: 1024 ** 3,
 *   onRecord: (r) =>
 *     r.targetUri && index.push({
 *       url: r.targetUri, date: r.date, filename: r.filename, offset: r.offset, length: r.length,
 *       ...(r.status === undefined ? {} : { status: r.status }),
 *       ...(r.mime === undefined ? {} : { mime: r.mime }),
 *       ...(r.payloadDigest === undefined ? {} : { digest: r.payloadDigest }),
 *     }),
 * });
 * const wacz = createWaczStream(
 *   { warcs, index, pages: [{ url: "https://example.com/", ts: "2026-11-24T10:00:00Z" }], title: "Example" },
 *   { maxEntryBytes: 2 * 1024 ** 3, maxArchiveBytes: 64 * 1024 ** 3 },
 * );
 * await fs.writeFile("/example.wacz", wacz);
 * ```
 *
 * The defaults cap the file at 1 GiB in total and 64 MiB per file. Raise
 * `maxEntryBytes` and `maxArchiveBytes` for larger WARCs. ZIP64 is on, so the
 * caps may pass 4 GiB; ZIP64 fields appear only where a size or offset needs
 * them, and a small WACZ is plain ZIP32. Pass `zip64: false` to refuse ZIP64.
 */
export function createWaczStream(
  input: WaczWriteInputType,
  options: ZipWriteOptionsType = {},
): ReadableStream<Uint8Array> {
  const format = input.indexFormat ?? "auto";
  if (format !== "cdxj" && format !== "zipnum" && format !== "auto") throw new TypeError("Unknown WACZ index format.");
  const list = Array.isArray(input.warcs) ? input.warcs as readonly WaczFileType[] : undefined;
  if (list !== undefined) {
    if (list.length === 0) throw new TypeError("A WACZ needs at least one WARC file.");
    for (const warc of list) assertWarc(warc);
  }
  for (const file of input.files ?? []) {
    if (/^(archive|indexes|pages)\//.test(file.name) || /^datapackage(-digest)?\.json$/.test(file.name)) {
      throw new TypeError(`${file.name} is reserved by the WACZ layout.`);
    }
    for (const part of file.name.split("/")) assertName(part, "File");
  }
  for (const page of input.pages) {
    if (typeof page.url !== "string" || typeof page.ts !== "string") throw new TypeError("Each page needs url and ts.");
  }
  const resources: WaczResourceType[] = [];
  const done = (resource: WaczResourceType) => void resources.push(resource);
  async function* entries(): AsyncGenerator<ZipWriteEntryType> {
    let warcs = 0;
    const names = new Set<string>();
    for await (const warc of input.warcs) {
      assertWarc(warc);
      if (names.has(warc.name)) throw new TypeError(`Two WARC files are named ${warc.name}.`);
      names.add(warc.name);
      warcs++;
      yield track(`archive/${warc.name}`, warc, done, "store");
    }
    if (warcs === 0) throw new TypeError("A WACZ needs at least one WARC file.");
    for (const file of input.files ?? []) yield track(file.name, file, done, file.compression ?? "deflate");
    const index = typeof input.index === "string" ? input.index : createCdxj(input.index);
    const text = encoder.encode(index);
    const format = input.indexFormat ?? "auto";
    const compressed = format === "zipnum" || (format === "auto" && text.length >= ZIPNUM_MIN_BYTES);
    if (compressed) {
      const zipnum = await createZipnum(index, {
        ...(input.indexBlockLines === undefined ? {} : { blockLines: input.indexBlockLines }),
      });
      // The blocks are gzip already; a second DEFLATE would also break their byte offsets.
      yield track("indexes/index.cdx.gz", { name: "index.cdx.gz", source: zipnum.data }, done, "store");
      yield track("indexes/index.idx", { name: "index.idx", source: encoder.encode(zipnum.index) }, done, "deflate");
    } else {
      yield track("indexes/index.cdxj", { name: "index.cdxj", source: text }, done, "deflate");
    }
    const pages = [
      JSON.stringify({ format: "json-pages-1.0", id: "pages", title: "All Pages" }),
      ...input.pages.map((page) => JSON.stringify(page)),
    ];
    yield track(
      "pages/pages.jsonl",
      { name: "pages.jsonl", source: encoder.encode(`${pages.join("\n")}\n`) },
      done,
      "deflate",
    );
    const expected = warcs + (input.files?.length ?? 0) + (compressed ? 3 : 2);
    // The ZIP writer reads each entry to its end before asking for the next.
    if (resources.length !== expected) throw new Error("A WACZ file was not fully written before its manifest.");
    const manifest = {
      profile: "data-package",
      wacz_version: "1.1.1",
      ...(input.title === undefined ? {} : { title: input.title }),
      ...(input.description === undefined ? {} : { description: input.description }),
      created: (input.created ?? new Date()).toISOString(),
      software: input.software ?? "@okikio/opfs",
      ...(input.mainPageUrl === undefined ? {} : { mainPageUrl: input.mainPageUrl }),
      ...(input.mainPageDate === undefined ? {} : { mainPageDate: input.mainPageDate }),
      resources,
    };
    const manifestBytes = encoder.encode(`${JSON.stringify(manifest, null, 2)}\n`);
    yield { name: "datapackage.json", source: manifestBytes, size: manifestBytes.length, compression: "deflate" };
    const hash = new Sha256();
    hash.update(manifestBytes);
    const digest = encoder.encode(
      `${JSON.stringify({ path: "datapackage.json", hash: `sha256:${hex(hash.digest())}` }, null, 2)}\n`,
    );
    yield { name: "datapackage-digest.json", source: digest, size: digest.length, compression: "deflate" };
  }
  return createZipStream(entries(), { zip64: true, ...options });
}
