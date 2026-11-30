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
  /** Path of the file in the bag, with `/` separators. */
  readonly path: string;
  /** Size of the file in bytes. */
  readonly size: number;
  /** Identity of the bytes, such as an ETag or version, when the source gives one. */
  readonly identity?: string;
  /** Why the bytes can be trusted to stay the same: `immutable`, `provider` evidence, a `caller` promise, or `unverified`. */
  readonly stability: "immutable" | "provider" | "caller" | "unverified";
}

/** A digest declaration remains untrusted, including when its syntax is valid. */
export interface BagitRowType {
  /** Path of the file, decoded from the manifest line. */
  readonly path: string;
  /** Path of the file as the manifest line writes it, with percent-encoding. */
  readonly encodedPath: string;
  /** Checksum of the file, as hexadecimal text. */
  readonly checksum: string;
}

/** Unknown algorithm labels are inspectable but never mapped optimistically to WebCrypto. */
export interface BagitManifestType {
  /** Position of the manifest in the bag, from 0. */
  readonly id: number;
  /** Path of the manifest file in the bag. */
  readonly path: string;
  /** `payload` for a `manifest-*.txt` file, `tag` for a `tagmanifest-*.txt` file. */
  readonly kind: "payload" | "tag";
  /** Checksum algorithm from the manifest file name, such as `sha256`. */
  readonly algorithm: string;
  /** Lines of the manifest, in file order. */
  readonly rows: readonly BagitRowType[];
}

/** Bag-info values retain continuation line breaks normalized to LF; indentation is excluded. */
export interface BagitFieldType {
  /** Label of the `bag-info.txt` field, as written. */
  readonly label: string;
  /** Value of the field, with continuation lines joined. */
  readonly value: string;
}

/** A fetch declaration has no executable URL or allocation authority. Length stays an exact decimal string. */
export interface BagitFetchType {
  /** URL of the `fetch.txt` line. */
  readonly url: string;
  /** Length in bytes from the line, or `null` when the line gives `-`. */
  readonly length: string | null;
  /** Path in the bag where the fetched file goes. */
  readonly path: string;
}

/** Coverage refers only to this supplied inventory; it is neither RFC-wide validity nor authentication. */
export interface BagitCoverageType {
  /** The check covered only the files that the caller supplied. */
  readonly scope: "supplied-inventory";
  /** True when the supplied files include a `data/` directory. */
  readonly dataDirectoryPresent: boolean;
  /** Problems found between the manifests and the supplied files. */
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
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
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
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Limits and cancellation for reading one payload file from a bag. */
export interface BagitReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
}

/** Explicit whole-file hashing, independent of raw preview reads. */
export interface BagitVerifyOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Web Crypto `digest` implementation for content hashes. */
  readonly subtle: Pick<SubtleCrypto, "digest">;
  /** Default 1 MiB, hard maximum 16 MiB. WebCrypto may allocate additional internal copies. */
  readonly maxVerifyBytes?: number;
}

/** One file against one manifest entry, never a whole-bag or author assertion. */
export interface BagitVerificationType {
  /** The verification covered one selected file. */
  readonly scope: "selected-file";
  /** The file digest was compared with its manifest line. */
  readonly integrity: "manifest-digest";
  /** Path of the manifest that gave the expected checksum. */
  readonly manifest: string;
  /** The file that was verified. */
  readonly file: BagitFileType;
  /** Digest algorithm that was used. */
  readonly algorithm: "SHA-256" | "SHA-512";
  /** Expected checksum from the manifest, as hexadecimal text. */
  readonly checksum: string;
  /** Work charged while opening. */
  readonly work: FormatWorkType;
}

/** A frozen metadata view backed by captured, borrowed file capabilities. */
export interface BagitArchive {
  /** BagIt version from `bagit.txt`. */
  readonly version: "1.0";
  /** Tag file character encoding from `bagit.txt`. */
  readonly encoding: "UTF-8";
  /** Files of the bag that the caller supplied. */
  readonly files: readonly BagitFileType[];
  /** Payload and tag manifests of the bag. */
  readonly manifests: readonly BagitManifestType[];
  /** Fields of `bag-info.txt`, in file order. */
  readonly info: readonly BagitFieldType[];
  /** Lines of `fetch.txt`, in file order. */
  readonly fetch: readonly BagitFetchType[];
  /** How the manifests compare with the supplied files. */
  readonly coverage: BagitCoverageType;
  /** Work charged while opening. */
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
