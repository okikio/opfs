/** Public types of the UnixFS reader: options, nodes, listings, reads and work counters. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Borrowed block acquisition. Honor maxBytes before collecting a response when the backing API permits it.
 * The returned native byte view is copied and independently hashed; a reader's verification label is never trusted.
 * Callback allocation is opaque to this library, so its size checks bound owned copies, not foreign allocations.
 */
export type UnixfsBlockReaderType = (
  cid: string,
  options: { readonly maxBytes: number; readonly signal?: AbortSignal },
) => Promise<Uint8Array>;
/** Finite local policies, not UnixFS format maxima. All parent ledgers survive child opens and source reads. */
export interface UnixfsOptionsType extends FormatLimitsType {
  /** Web Crypto `digest` implementation for content hashes. */
  readonly subtle: Pick<SubtleCrypto, "digest">;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Opt in to Kubo/Boxo's fanout-256 HAMT interpretation. Omission refuses HAMT nodes.
   * Native shortened high-bucket-byte-first bitmaps and big-endian Murmur routing differ from
   * the pinned UnixFS draft wording. Other fanouts/hash types are refused, never autodetected.
   */ readonly hamtProfile?: "kubo-fanout-256";
  /** Returned HAMT list entries: default 16384, hard 65536; not a format maximum. */ readonly maxDirectoryEntries?:
    number;
  /** Whole serialized block: default 1 MiB, hard 8 MiB. */ readonly maxBlockBytes?: number;
  /** Links per node: default 16384, hard 65536. */ readonly maxLinks?: number;
  /** Graph edges from this root: default 64, hard 128. */ readonly maxDepth?: number;
  /** Serialized Name bytes and caller UTF16 preflight: default 4096, hard 65536. HAMT includes its two-byte prefix. */ readonly maxNameBytes?:
    number;
  /** Estimated node index bytes per operation: default 4 MiB, hard 16 MiB. */ readonly maxIndexBytes?: number;
  /** Node admissions per operation, including cached references: default 4096, hard 65536. */ readonly maxNodes?:
    number;
  /** Traversed edges per operation, including cache hits: default 100000, hard 1000000. */ readonly maxEdges?: number;
  /** Parser, lookup, bitmap and bounded routing arithmetic work: default 16 Mi, hard 64 Mi. */ readonly maxSteps?:
    number;
  /** Operation-local retained block cache: default 4 MiB, hard 16 MiB; zero disables it. */ readonly maxCacheBytes?:
    number;
}
/** A call narrows parent authority; it cannot replace opening cancellation or lifetime accounting. */
export interface UnixfsCallOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}
/** Exact buffered logical range; default length is the remaining file. Hard returned allocation is 16 MiB. */
export interface UnixfsReadOptionsType extends UnixfsCallOptionsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
}
/** Metadata is inert. Missing mode or time stays absent; it is never applied to a host file. */
export interface UnixfsMetadataType {
  /** Mode as stored, with the high bits. */
  readonly modeRaw?: number;
  /** Unix permission bits. */
  readonly mode?: number;
  /** Modification time as stored: seconds as a decimal string, and nanoseconds. */
  readonly mtime?: { readonly seconds: string; readonly nanoseconds?: number };
}
/** Tsize is a declared cumulative serialized-DAG hint, never logical file length or trustworthy accounting. */
export interface UnixfsLinkType {
  /** Link name. */
  readonly name: string;
  /** CID of the linked node. */
  readonly cid: string;
  /** Cumulative size from the link, as a decimal string. */
  readonly tsize?: string;
}
/** Acquired serialized bytes, hash/materialization work, returned bytes and bounded graph/parser work are separate. */
export interface UnixfsWorkType extends FormatWorkType {
  /** Nodes that were read. */
  readonly nodes: number;
  /** Links that were followed. */
  readonly edges: number;
  /** Links that were decoded. */
  readonly links: number;
  /** Steps that were used. */
  readonly steps: number;
  /** Bytes of the in-memory index. */
  readonly indexBytes: number;
  /** Bytes of the block cache. */
  readonly cacheBytes: number;
  /** Block reads that the cache answered. */
  readonly cacheHits: number;
  /** Touched HAMT shards, including operation-cache reuse. */ readonly hamtShards: number;
  /** Literal-name hash calls and admitted UTF8 input bytes; these are routing work only. */ readonly nameHashes:
    number;
  /** Bytes that were hashed. */
  readonly hashBytes: number;
  /** Entries materialized by a complete HAMT list, without opening their targets. */ readonly directoryEntries: number;
}
/** Every acquired block matched its CID. Untouched branches can still be absent or internally inconsistent. */
export interface UnixfsReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Each block of the range was checked against its SHA-256 CID. */
  readonly integrity: "sha2-256-blocks";
  /** The read covers a selected range of one file. */
  readonly scope: "selected-file-range";
  /** Work charged by this read. */
  readonly work: UnixfsWorkType;
}
/** Complete selected-file traversal includes zero-length children; it says nothing about directory siblings. */
export interface UnixfsVerificationType {
  /** Each block of the file was checked against its SHA-256 CID. */
  readonly integrity: "sha2-256-blocks";
  /** The verification covers the whole file. */
  readonly scope: "complete-file";
  /** Work charged by the verification. */
  readonly work: UnixfsWorkType;
}
/** Fields that every verified UnixFS node has, whatever its kind. */
export interface UnixfsBaseType {
  /** CID of the node. */
  readonly cid: string;
  /** The block of the node was checked against its SHA-256 CID. */
  readonly integrity: "sha2-256-block";
  /** Metadata of the node. */
  readonly metadata: UnixfsMetadataType;
  /** Work for opening this node, not cumulative work for all later operations. */ readonly work: UnixfsWorkType;
}
/** Logical size is committed by this verified node's inline bytes and child-size declarations. */
export interface UnixfsFile extends UnixfsBaseType {
  /** Always `"file"`. */
  readonly kind: "file";
  /** Size of the file in bytes. */
  readonly size: number;
  /**
   * Reads the file's bytes, or a range of them.
   * @param options Range, limits and cancellation.
   */
  read(options?: UnixfsReadOptionsType): Promise<UnixfsReadType>;
  /**
   * Reads every block of the file and checks each one against its CID.
   * @param options Limits and cancellation.
   */
  verify(options?: UnixfsCallOptionsType): Promise<UnixfsVerificationType>;
  /** Immutable logical provenance; each read verifies selected blocks but does not prove complete-file availability. */
  source(options?: UnixfsCallOptionsType): ByteSource;
}
/** A complete local link list is not proof that any child block exists. Original link ordering is retained. */
export interface UnixfsDirectory extends UnixfsBaseType {
  /** Always `"directory"`. */
  readonly kind: "directory";
  /** Links of the directory. */
  readonly entries: readonly UnixfsLinkType[];
  /** Exact literal Name lookup, including punctuation. This is not an IPFS path or URI resolver. */
  open(name: string, options?: UnixfsCallOptionsType): Promise<UnixfsNodeType>;
}
/** Complete bounded name inventory for this directory. Target file DAGs are not inspected. */
export interface UnixfsListingType {
  /** Links of the directory. */
  readonly entries: readonly UnixfsLinkType[];
  /** Each block was checked against its SHA-256 CID. */
  readonly integrity: "sha2-256-blocks";
  /** The list covers every link of the directory. */
  readonly scope: "complete-directory-links";
  /** HAMT profile that the reader supports. */
  readonly profile: "kubo-fanout-256";
  /** Work charged by the list. */
  readonly work: UnixfsWorkType;
}
/** An explicitly selected native HAMT profile; opening verifies only the local shard.
 * open() checks the selected route and its local leaf routing. list() visits all directory shards,
 * validates every name's route, and materializes a finite link inventory; it never opens target files.
 */
export interface UnixfsHamt extends UnixfsBaseType {
  /** Always `"hamt-directory"`. */
  readonly kind: "hamt-directory";
  /** HAMT profile that the reader supports. */
  readonly profile: "kubo-fanout-256";
  /**
   * Finds `name` in the sharded directory and opens that node.
   * @param name Entry name.
   * @param options Limits and cancellation.
   */
  open(name: string, options?: UnixfsCallOptionsType): Promise<UnixfsNodeType>;
  /**
   * Lists the entries of the sharded directory.
   * @param options Limits and cancellation.
   */
  list(options?: UnixfsCallOptionsType): Promise<UnixfsListingType>;
}
/** Target bytes are an owned metadata copy. They are never followed or treated as a file's contents. */
export interface UnixfsSymlinkType extends UnixfsBaseType {
  /** Always `"symlink"`. */
  readonly kind: "symlink";
  /** Link target bytes, as stored. */
  readonly target: Uint8Array;
}
/** Any UnixFS node: a file, a directory, a sharded directory or a symlink. */
export type UnixfsNodeType = UnixfsFile | UnixfsDirectory | UnixfsHamt | UnixfsSymlinkType;
