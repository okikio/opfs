/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Stored numeric values. Integer64 stays BigInt rather than losing precision in Number. */
export type Hdf5ValuesType =
  | Uint8Array
  | Int8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | BigUint64Array
  | BigInt64Array
  | Float32Array
  | Float64Array;

/** One standard, full-precision scalar layout; this is not an arbitrary HDF5 datatype interpreter. */
export interface Hdf5DatatypeType {
  /** Number class. */
  readonly kind: "signed" | "unsigned" | "float";
  /** Size of one value in bytes. */
  readonly bytes: 1 | 2 | 4 | 8;
  /** Byte order. */
  readonly endian: "little" | "big";
}

/** Literal direct root link. Link targets remain metadata, never traversal instructions. */
export interface Hdf5LinkType {
  /** Link name, decoded as text. */
  readonly name: string;
  /** Link name bytes, as stored. */
  readonly nameBytes: Uint8Array;
  /** Link type. */
  readonly kind: "hard" | "soft";
  /** Object header address, for a hard link. */
  readonly objectAddress?: number;
  /** Target path, for a soft link. */
  readonly target?: string;
}

/** Counts reserved work, including failed attempts. Metadata visits count replayed work, not unique objects. */
export interface Hdf5WorkType extends FormatWorkType {
  /** Metadata bytes that were read. */
  readonly metadataBytes: number;
  /** B-tree and heap nodes that were read. */
  readonly nodes: number;
  /** Object header messages that were read. */
  readonly messages: number;
  /** Links that were read. */
  readonly links: number;
}

/** Generic byte owners and ancestor cancellation remain authoritative for all derived views. */
export interface Hdf5CallOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** A deliberately selected legacy writer grammar, not complete HDF5/netCDF-4 support. */
export interface Hdf5OpenOptionsType extends Hdf5CallOptionsType {
  /** HDF5 profile that the reader supports. */
  readonly profile: "classic-contiguous";
  /** Total metadata bytes visited during this file lifetime: default 4 MiB, hard 16 MiB. */ readonly maxMetadataBytes?:
    number;
  /** Root links retained: default 4096, hard 65536. */ readonly maxLinks?: number;
  /** Metadata node visits: default 4096, hard 16384. */ readonly maxNodes?: number;
  /** Object messages visited: default 16384, hard 65536. */ readonly maxMessages?: number;
  /** Continuation depth: default 16, hard 64. */ readonly maxDepth?: number;
  /** Array rank: default 16, hard 32. */ readonly maxRank?: number;
  /** Literal name/soft-target UTF8 bytes: default 4096, hard 65536. */ readonly maxNameBytes?: number;
  /** Selected elements per operation: default 1,048,576, hard 4,194,304. */ readonly maxElements?: number;
  /** Selected bytes per operation: default 8 MiB, hard 32 MiB. */ readonly maxReadBytes?: number;
  /** Explicitly accept a source without snapshot stability evidence. Default false. */ readonly allowUnverifiedSource?:
    boolean;
}

/** Flat C-order element selection, with the last dataset dimension varying fastest. */
export interface Hdf5ReadOptionsType extends Hdf5CallOptionsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of elements to read. Default: to the end of the data. */
  readonly count?: number;
}

/** Payload checksum/authentication is not provided by this contiguous profile. */
export interface Hdf5ReadType {
  /** The values that were read. */
  readonly values: Hdf5ValuesType;
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged by this read. */
  readonly work: Hdf5WorkType;
}

/** One allocated numeric extent. Source views retain the borrowed source's evidence and ownership. */
export interface Hdf5Dataset {
  /** Name of the dataset. */
  readonly name: string;
  /** Object header address. */
  readonly objectAddress: number;
  /** Length of each dimension. */
  readonly shape: readonly number[];
  /** Number of elements. */
  readonly elements: number;
  /** Datatype of the elements. */
  readonly datatype: Hdf5DatatypeType;
  /** Address of the contiguous data, or `undefined` when no data is stored. */
  readonly dataAddress: number | undefined;
  /** Size of the data in bytes. */
  readonly byteLength: number;
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged while opening. */
  readonly work: Hdf5WorkType;
  /**
   * Reads the dataset's values into a typed array.
   * @param options Limits and cancellation.
   */
  read(options?: Hdf5ReadOptionsType): Promise<Hdf5ReadType>;
  /** Raw stored bytes retain file byte order; no value conversion, checksum or ownership transfer occurs. */
  source(options?: Hdf5CallOptionsType): ByteSource;
}

/** Complete direct root links only within the admitted classic tree profile; no recursive graph claim. */
export interface Hdf5File {
  /** HDF5 profile that the reader supports. */
  readonly profile: "classic-contiguous";
  /** The file covers the links of the root group only. */
  readonly scope: "root-links";
  /** The format gives no checksum for these bytes. */
  readonly integrity: "not-provided";
  /** Work charged while opening. */
  readonly work: Hdf5WorkType;
  /**
   * Lists the links in the root group.
   * @param options Limits and cancellation.
   */
  list(options?: Hdf5CallOptionsType): readonly Hdf5LinkType[];
  /**
   * Opens the dataset that the root group links as `name`.
   * @param name Link name in the root group.
   * @param options Limits and cancellation.
   */
  dataset(name: string, options?: Hdf5CallOptionsType): Promise<Hdf5Dataset>;
}
