/**
 * Types for opened WACZ files: pages, the archive handle, and verification
 * options and results. Import them from `@okikio/opfs/archive/wacz/types`, or
 * from `@okikio/opfs/archive/wacz`, which re-exports them.
 *
 * @module
 */
import type { ZipArchive, ZipOpenOptionsType } from "../zip/types.ts";
import type { WarcArchive, WarcOpenOptionsType } from "../warc/mod.ts";
import type { CdxjRecordType } from "./cdxj.ts";
import type { DigestOptionsType } from "./digest.ts";
import type { WaczPackageType } from "./manifest.ts";

export type { CdxjInputType, CdxjRecordType } from "./cdxj.ts";
export type { DigestOptionsType } from "./digest.ts";
export type { WaczPackageType, WaczResourceType } from "./manifest.ts";

/** One line of `pages/pages.jsonl` after the header line. */
export interface WaczPageType {
  /** Page URL. */
  readonly url: string;
  /** RFC 3339 capture time. */
  readonly ts: string;
  /** Page title, for replay tools to show in the page list. */
  readonly title?: string;
  /** Page id, unique within the page list. `verify()` reports two pages with one id. */
  readonly id?: string;
  /** Text extracted from the page, for search. */
  readonly text?: string;
  /** Bytes of the page and its resources. */
  readonly size?: number;
  /** Other fields, kept as written. */
  readonly [field: string]: unknown;
}

/**
 * What {@link WaczArchive.verify} found. `valid` is true only when no part is missing and no check failed;
 * `errors` say which check failed. The counts show how much was checked, so a `valid` result with 0 records means
 * no index line was tested.
 */
export interface WaczVerificationType {
  /** True when nothing is missing and no check failed. */
  readonly valid: boolean;
  /** Failed checks, one sentence each. */
  readonly errors: readonly string[];
  /** Required WACZ parts that are absent: `archive/`, `indexes/`, `pages/pages.jsonl`. */
  readonly missing: readonly string[];
  /** Resources whose size and sha256 matched. */
  readonly checked: number;
  /** CDXJ lines whose WARC record matched them; see `checkReplay` in `./verify.ts`. */
  readonly records: number;
  /** Compressed-index blocks that matched their `index.idx` line; see `checkZipnum` in `./verify.ts`. */
  readonly blocks: number;
  /**
   * Indexed records whose `WARC-Block-Digest` and `WARC-Payload-Digest`
   * matched their bytes. Zero unless `verify` got `subtle`.
   */
  readonly digests: number;
}

/**
 * Options for {@link WaczArchive.verify}. Without `digests`, verification checks sizes, hashes, indexes and
 * record framing, but not record digests.
 */
export interface WaczVerifyOptionsType {
  /**
   * Also hash each indexed record and compare its `WARC-Block-Digest` and
   * `WARC-Payload-Digest`. Pass `{ subtle: crypto.subtle }`. Records larger
   * than `maxVerifyBytes` (default 1 MiB) are not hashed and not counted.
   */
  readonly digests?: DigestOptionsType;
}

/** Options for {@link openWacz}. ZIP limits apply to every later read through this WACZ. */
export interface WaczOpenOptionsType extends ZipOpenOptionsType {
  /** Largest `datapackage.json`, pages or index file read as text. Default 16 MiB. */
  readonly maxTextBytes?: number;
}

/** An opened WACZ. It borrows the source and the ZIP reader. */
export interface WaczArchive {
  /** The ZIP reader, for files this API does not model. */
  readonly zip: ZipArchive;
  /** Parsed `datapackage.json`. */
  readonly package: WaczPackageType;
  /** WARC file names under `archive/`, without the folder. */
  readonly warcs: readonly string[];
  /** Reads `pages/<name>`, default `pages.jsonl`. The header line is skipped. */
  readPages(name?: string): Promise<WaczPageType[]>;
  /** Reads and parses every CDXJ file under `indexes/`, plain or gzip. ZipNum `.idx` files are skipped. */
  readIndex(): Promise<CdxjRecordType[]>;
  /**
   * Returns the CDXJ records for one URL, oldest first.
   *
   * With a compressed index (`index.idx` and `index.cdx.gz`), this reads the
   * small `.idx` file once, then only the gzip blocks that can hold the URL,
   * and checks each block's digest. That is the lookup a replay tool does over
   * HTTP range reads. Plain CDXJ files are read whole on the first call and
   * kept. Records match on the SURT key and then the exact `url`.
   */
  findRecords(url: string): Promise<CdxjRecordType[]>;
  /** Opens `archive/<filename>` as a WARC. The file must be STORED in the ZIP. */
  openWarc(filename: string, options?: WarcOpenOptionsType): Promise<WarcArchive>;
  /**
   * Checks `datapackage-digest.json`, then every resource's size and sha256,
   * that every ZIP file is listed, and that the required parts exist. Then it
   * follows every CDXJ line into its WARC record and checks each compressed
   * index block. Reads every file once, plus each indexed record's head.
   *
   * With `digests`, it also hashes each indexed record to check its WARC
   * digests; see {@link WaczVerifyOptionsType}.
   */
  verify(options?: WaczVerifyOptionsType): Promise<WaczVerificationType>;
}
