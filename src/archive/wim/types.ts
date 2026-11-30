/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Physical resource identity is independent of filenames and image indices. */
export interface WimResourceType {
  readonly id: number;
  readonly kind: "metadata" | "data";
  readonly offset: number;
  /** Logical decoded resource bytes. */ readonly size: number;
  /** Physical bytes including a compressed resource's chunk table. */ readonly storedSize: number;
  readonly compression: "stored" | "xpress-huffman" | "lzx";
  readonly sha1: string;
  readonly references: number;
}

/** Metadata resources are assigned by their order in the blob table, not XML or physical order. */
export interface WimImageType {
  readonly index: number;
  readonly name?: string;
  readonly metadata: number;
}

/** Extra stream declarations remain visible, but this first profile does not interpret their data semantics. */
export interface WimStreamType {
  readonly name: string;
  readonly sha1: string;
}

/** Reparse points, encrypted entries and alternate streams never become an ordinary-file read accidentally. */
export interface WimEntryType {
  readonly id: number;
  readonly path: string;
  readonly type: "file" | "directory" | "reparse" | "encrypted";
  readonly attributes: number;
  readonly security: number | null;
  readonly sha1: string;
  readonly resource?: number;
  readonly size: number;
  readonly hardlink: string;
  readonly streams: readonly WimStreamType[];
}

/** Source/crypto capabilities are borrowed and captured before the first asynchronous read. */
export interface WimOpenOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly allowUnverifiedSource?: boolean;
  readonly subtle?: SubtleCrypto;
  /** Default 128 images. */ readonly maxImages?: number;
  /** Default 50000 resources. Table entries are 50 bytes each. */ readonly maxResources?: number;
  /** Default 16 MiB estimate, 256 bytes per retained resource. */ readonly maxResourceIndexBytes?: number;
  /** Default 4 MiB, hard 8 MiB. */ readonly maxTableBytes?: number;
  /** Default 1 MiB, hard 8 MiB. */ readonly maxXmlBytes?: number;
  /** Per-resource chunk table: default 256 KiB, hard 2 MiB. */ readonly maxChunkTableBytes?: number;
  /** Per-resource XPRESS chunks: default 65536, hard 262144. */ readonly maxXpressChunks?: number;
  /** Per-read XPRESS work: default 16 Mi, hard 64 Mi steps. */ readonly maxXpressSteps?: number;
  /** Per-resource LZX chunks: default 65536, hard 262144. */ readonly maxLzxChunks?: number;
  /** Per-read LZX kernel work: default 16 Mi, hard 64 Mi steps. */ readonly maxLzxSteps?: number;
  /** Per-read internal LZX blocks: default 8192, hard 65536. */ readonly maxLzxBlocks?: number;
  /** Whole-buffer SHA1 input: default 1 MiB, hard 16 MiB. */ readonly maxVerifyBytes?: number;
}

/** Full verification can read/hash the complete resource even when only a prefix is returned. */
export interface WimReadOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  readonly offset?: number;
  readonly length?: number;
  /** Default true. Requires injected SubtleCrypto; false returns pending evidence. */ readonly verify?: boolean;
}

/** Resource SHA1 checks are consistency evidence, not authenticity or whole-image verification. */
export interface WimReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "resource-sha1-verified" | "pending" | "not-provided";
  readonly work: FormatWorkType;
  /** Cumulative XPRESS work in this operation; zero for other resource encodings. */ readonly xpressSteps: number;
  /** Cumulative LZX work, including E8 reversal; zero for other encodings. */ readonly lzxSteps: number;
  /** Internal LZX blocks parsed across selected chunks. */ readonly lzxBlocks: number;
}

/** The entire selected metadata resource is buffered; other image metadata is not parsed. */
export interface WimImageOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  /** Default true. Verify the selected metadata resource SHA1 before parsing. */ readonly verify?: boolean;
  /** Default 8 MiB, hard 16 MiB. */ readonly maxMetadataBytes?: number;
  /** Default 10000, including the unnamed root. */ readonly maxEntries?: number;
  /** Default 32, hard 64. */ readonly maxDepth?: number;
  /** Default 32 extra streams per entry. */ readonly maxStreams?: number;
  /** Default 4096 security descriptors. They remain opaque and are never applied. */ readonly maxSecurity?: number;
  /** Default 4096 bytes for one UTF16LE component. */ readonly maxNameBytes?: number;
  /** Default 4096 UTF16 code units for one full path. */ readonly maxPathLength?: number;
  /** Default 4 MiB estimate: occupancy bitmap +256/entry + path UTF16 bytes +128/stream. */ readonly maxIndexBytes?:
    number;
}

/** Read-only namespace; file IDs are physical dentry ordinals and paths are never host destinations. */
export interface WimImageView {
  readonly image: WimImageType;
  readonly entries: readonly WimEntryType[];
  readonly metadataIntegrity: "resource-sha1-verified" | "pending";
  /** Codec work for this image's metadata read; later file reads report their own work. */
  readonly xpressSteps: number;
  /** LZX steps for this selected metadata resource, including E8 reversal. */ readonly lzxSteps: number;
  /** Internal LZX blocks for this selected metadata resource. */ readonly lzxBlocks: number;
  readonly work: FormatWorkType;
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: WimReadOptionsType): Promise<WimReadType>;
  /**
   * Returns a byte source over entry `id`. Nothing is read until you read the source.
   * @param id Entry ID from the archive index.
   */
  source(id: number, options?: Omit<WimReadOptionsType, "verify">): ByteSource;
}

/** The original source remains borrowed. Integrity-table presence is not verification. */
export interface WimArchive {
  readonly format: "wim";
  readonly profile: "uncompressed-1.13" | "xpress-huffman-32k-1.13" | "lzx-32k-1.13";
  readonly images: readonly WimImageType[];
  readonly resources: readonly WimResourceType[];
  readonly integrityTable: "absent" | "present-unverified";
  readonly provenance: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  readonly work: FormatWorkType;
  /**
   * Opens image `index` and reads its directory tree.
   * @param index Image number, starting at 1 as WIM numbers them.
   * @param options Limits and cancellation for reading the image metadata.
   */
  image(index: number, options?: WimImageOptionsType): Promise<WimImageView>;
  /**
   * Reads entry `id` into memory, within the archive limits and `options`.
   * @param id Entry ID from the archive index.
   * @param options Limits and cancellation for this read.
   */
  read(id: number, options?: WimReadOptionsType): Promise<WimReadType>;
  /** Exact logical resource bytes; compressed reads decode intersecting chunks without SHA1 verification. */
  source(id: number, options?: Omit<WimReadOptionsType, "verify">): ByteSource;
}
