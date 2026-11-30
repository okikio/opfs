/** Public types of the QCOW2 reader: options, guest segments, reads and the opened image. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Opening limits remain aggregate authority for every later read and nested source. */
export interface Qcow2OpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Default: 1 TiB of logical guest bytes. This does not authorize a guest-sized allocation. */
  readonly maxGuestBytes?: number;
  /** Default: 8 MiB of serialized metadata inspected, including repeated header bytes. */
  readonly maxMetadataBytes?: number;
  /** Default: 1,048,576 serialized table entries admitted, including unused entries. L2 validation uses two passes. */
  readonly maxTableEntries?: number;
  /** Default: 1,024 distinct L2 table clusters. The metadata byte cap also applies. */
  readonly maxL2Tables?: number;
  /** Default: 65,536 distinct refcount-block extents. Their counter values are not inspected. */
  readonly maxRefcountBlocks?: number;
  /** Default: 4,096 guest cluster segments per selection, before output allocation. */
  readonly maxSegments?: number;
  /** Default: false. An identifier alone does not prove stable replay. */
  readonly allowUnverifiedSource?: boolean;
}
/** Exact guest selection; opening limits and cancellation cannot be replaced. */
export interface Qcow2ReadOptionsType extends FormatLimitsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
/** Additional aggregate lifetime limits for a borrowed exact-range guest source. */
export interface Qcow2SourceOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
/** One selected cluster intersection. A zero region never causes payload I/O. */
export interface Qcow2SegmentType {
  /** Offset of the segment in the virtual disk. */
  readonly offset: number;
  /** Length of the segment in bytes. */
  readonly length: number;
  /** `allocated` for stored data, `hole` for unallocated space, `zero` for a cluster marked as zero. */
  readonly kind: "allocated" | "hole" | "zero";
  /** Present for allocated bytes and preallocated explicit-zero bytes. */
  readonly sourceOffset?: number;
  /** A wire hint only. The actual reference count is not checked. */
  readonly copied: boolean;
}
/** Owned guest bytes; QCOW2 mapping metadata provides no payload authentication. */
export interface Qcow2ReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}
/** An active mapping index. Refcount values and guest filesystems remain outside this profile. */
export interface Qcow2Image {
  /** QCOW2 version. */
  readonly version: 2 | 3;
  /** Size of the virtual disk in bytes. */
  readonly size: number;
  /** Cluster size in bytes. */
  readonly clusterSize: number;
  /** Size of the header in bytes. */
  readonly headerLength: number;
  /** Number of L2 tables. */
  readonly l2Tables: number;
  /** Number of refcount blocks. */
  readonly refcountBlocks: number;
  /** The reader checked the bounds of the active mapping. */
  readonly validation: "active-mapping-bounds";
  /** The reader did not check the refcounts. */
  readonly refcountValidation: "not-checked";
  /** These bytes have no checksum or authentication. */
  readonly integrity: "none";
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /** Pure, bounded selected-cluster inspection; no source reads or reference-count truth claim. */
  map(offset: number, length: number): readonly Qcow2SegmentType[];
  /**
   * Reads guest bytes from the virtual disk.
   * @param options Range, limits and cancellation.
   */
  read(options?: Qcow2ReadOptionsType): Promise<Qcow2ReadType>;
  /** No resource ownership transfers. Partial guest reads retain all opening authority. */
  source(options?: Qcow2SourceOptionsType): ByteSource;
}
