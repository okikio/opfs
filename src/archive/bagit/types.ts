/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Literal decoded inventory names, not host paths. Directories make an empty data/ explicit. */
export type BagitInputType = { readonly kind: "file"; readonly path: string; readonly source: ByteSource } | {
  readonly kind: "directory";
  readonly path: string;
};

/** Per-file provenance cannot establish an atomic snapshot across the entire bag. */
export interface BagitFileType {
  readonly path: string;
  readonly size: number;
  readonly identity?: string;
  readonly stability: "immutable" | "provider" | "caller" | "unverified";
}

/** A digest declaration remains untrusted, including when its syntax is valid. */
export interface BagitRowType {
  readonly path: string;
  readonly encodedPath: string;
  readonly checksum: string;
}

/** Unknown algorithm labels are inspectable but never mapped optimistically to WebCrypto. */
export interface BagitManifestType {
  readonly id: number;
  readonly path: string;
  readonly kind: "payload" | "tag";
  readonly algorithm: string;
  readonly rows: readonly BagitRowType[];
}

/** Bag-info values retain continuation line breaks normalized to LF; indentation is excluded. */
export interface BagitFieldType {
  readonly label: string;
  readonly value: string;
}

/** A fetch declaration has no executable URL or allocation authority. Length stays an exact decimal string. */
export interface BagitFetchType {
  readonly url: string;
  readonly length: string | null;
  readonly path: string;
}

/** Coverage refers only to this supplied inventory; it is neither RFC-wide validity nor authentication. */
export interface BagitCoverageType {
  readonly scope: "supplied-inventory";
  readonly dataDirectoryPresent: boolean;
  readonly issues: readonly {
    readonly code:
      | "missing-file"
      | "unlisted-payload"
      | "missing-tag-reference"
      | "fetch-not-manifested"
      | "fetch-size-mismatch"
      | "oxum-mismatch";
    readonly path: string;
    readonly manifest?: string;
  }[];
}

/** All values are implementation/policy ceilings, not limits imposed by BagIt. */
export interface BagitOpenOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly allowUnverifiedSource?: boolean;
  /** Default 10000 inventory records, including directories. */
  readonly maxFiles?: number;
  /** Default 64 total payload and tag manifests. */
  readonly maxManifests?: number;
  /** Default 100000 total manifest/fetch/metadata rows. */
  readonly maxRows?: number;
  /** Default 1 MiB per parsed tag file. */
  readonly maxTagBytes?: number;
  /** Default 8 MiB total parsed tag bytes. */
  readonly maxTotalTagBytes?: number;
  /** Default 8 KiB UTF8 path bytes. */
  readonly maxPathBytes?: number;
  /** Default 16 KiB UTF8 physical line bytes. */
  readonly maxLineBytes?: number;
  /** Accounted tag/path bytes plus 128 bytes per retained record; default 16 MiB. */
  readonly maxMetadataBytes?: number;
  /** Default 4096, admitted range 1..65536. */
  readonly maxChunkBytes?: number;
}

/** Buffered raw bytes do not inherit manifest fixity from a separate verification call. */
export interface BagitReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "none";
  readonly work: FormatWorkType;
}

/** Limits and cancellation for reading one payload file from a bag. */
export interface BagitReadOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
}

/** Explicit whole-file hashing, independent of raw preview reads. */
export interface BagitVerifyOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly subtle: Pick<SubtleCrypto, "digest">;
  /** Default 1 MiB, hard maximum 16 MiB. WebCrypto may allocate additional internal copies. */
  readonly maxVerifyBytes?: number;
}

/** One file against one manifest entry, never a whole-bag or author assertion. */
export interface BagitVerificationType {
  readonly scope: "selected-file";
  readonly integrity: "manifest-digest";
  readonly manifest: string;
  readonly file: BagitFileType;
  readonly algorithm: "SHA-256" | "SHA-512";
  readonly checksum: string;
  readonly work: FormatWorkType;
}

/** A frozen metadata view backed by captured, borrowed file capabilities. */
export interface BagitArchive {
  readonly version: "1.0";
  readonly encoding: "UTF-8";
  readonly files: readonly BagitFileType[];
  readonly manifests: readonly BagitManifestType[];
  readonly info: readonly BagitFieldType[];
  readonly fetch: readonly BagitFetchType[];
  readonly coverage: BagitCoverageType;
  readonly work: FormatWorkType;
  /**
   * Reads the payload file at `path` into memory, within the archive limits.
   * @param path Payload path as the bag lists it, such as `data/report.csv`.
   * @param options Limits and cancellation for this read.
   */
  read(path: string, options?: BagitReadOptionsType): Promise<BagitReadType>;
  /** Cumulative limits cover all reads through this wrapper; no disposal ownership transfers. */
  source(path: string, options?: FormatLimitsType & { readonly signal?: AbortSignal }): ByteSource;
  /**
   * Checks the payload file at `path` against one manifest's checksum.
   * @param manifestId Index of the manifest in the bag's manifest list.
   * @param path Payload path as the manifest lists it.
   * @param options Limits, cancellation and the hash functions to use.
   */
  verify(manifestId: number, path: string, options: BagitVerifyOptionsType): Promise<BagitVerificationType>;
}
