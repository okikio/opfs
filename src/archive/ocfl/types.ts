/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { OcflInventoryType } from "./schema.ts";

/** Literal object-relative paths; the reader never discovers files or follows links. */
export interface OcflInputType {
  /** Path of the file, relative to the object root. */
  readonly path: string;
  /** Bytes of the file. */
  readonly source: ByteSource;
}

/** Source evidence applies to one physical file, not an atomic snapshot of the object. */
export interface OcflFileType {
  /** Path of the file, relative to the object root. */
  readonly path: string;
  /** Size of the file in bytes. */
  readonly size: number;
  /** Identity of the bytes, such as an ETag or version, when the source gives one. */
  readonly identity?: string;
  /** Why the bytes can be trusted to stay the same: `immutable`, `provider` evidence, a `caller` promise, or `unverified`. */
  readonly stability: "immutable" | "provider" | "caller" | "unverified";
}

/** Logical state and physical copies are separate. The manifest array has no preferred replica. */
export interface OcflEntryType {
  /** Version that the logical path belongs to, such as `v1`. */
  readonly version: string;
  /** Logical path in that version. */
  readonly path: string;
  /** Content digest from the inventory. */
  readonly digest: string;
  /** Content paths that have this digest, with the supplied file for each path when there is one. */
  readonly copies: readonly { readonly path: string; readonly file?: OcflFileType }[];
}

/** These diagnostics cover supplied files only. Historical inventories remain unexamined. */
export interface OcflCoverageType {
  /** The check covered only the files that the caller supplied. */
  readonly scope: "supplied-object-files";
  /** Problems found between the inventory and the supplied files. */
  readonly issues: readonly {
    readonly code:
      | "missing-content"
      | "unlisted-content"
      | "declaration-missing"
      | "declaration-mismatch"
      | "sidecar-missing"
      | "sidecar-mismatch"
      | "head-inventory-missing"
      | "head-inventory-mismatch";
    readonly path: string;
  }[];
  /** How the head version inventory compares with the root inventory. */
  readonly headInventory: "equal" | "missing" | "different";
  /** Inventories of older versions were not examined. */
  readonly historicalInventories: "unexamined";
}

/** Ceilings are reader policy, not OCFL format limits. All counts are finite safe integers. */
export interface OcflOpenOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Default 10000. */ readonly maxFiles?: number;
  /** Default 1000. */ readonly maxVersions?: number;
  /** Total manifest/state/fixity path references and diagnostics; default 100000. */ readonly maxReferences?: number;
  /** Default 1 MiB, hard 16 MiB. */ readonly maxInventoryBytes?: number;
  /** UTF8 path bytes, default 8192. */ readonly maxPathBytes?: number;
  /** Retained raw JSON, source names and metadata estimate, default 16 MiB; not a JS heap bound. */ readonly maxMetadataBytes?:
    number;
  /** JSON nesting default 16, hard 64. */ readonly maxJsonDepth?: number;
  /** JSON tokens default 500000. */ readonly maxJsonTokens?: number;
  /** UTF8 bytes per decoded JSON string, default 65536. */ readonly maxStringBytes?: number;
  /** Physical read chunk default 4096, maximum 65536. */ readonly maxChunkBytes?: number;
}

/** An explicit copy is required when a digest has more than one manifest path. */
export interface OcflSelectOptionsType extends FormatLimitsType {
  /** Content path to read when one digest has more than one copy. */
  readonly contentPath?: string;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Whole-buffer WebCrypto is deliberately bounded, not presented as a streaming hash. */
export interface OcflVerifyOptionsType extends OcflSelectOptionsType {
  /** Web Crypto `digest` implementation for content hashes. */
  readonly subtle: Pick<SubtleCrypto, "digest">;
  /** Default 1 MiB, hard 16 MiB per verification. */ readonly maxVerifyBytes?: number;
}

/** Verification concerns exact cached inventory bytes or one selected physical content copy. */
export interface OcflVerificationType {
  /** What was verified: the inventory sidecar digest, or one content file. */
  readonly scope: "inventory-digest" | "selected-content";
  /** Digest algorithm of the inventory. */
  readonly algorithm: "sha256" | "sha512";
  /** Expected digest, as hexadecimal text. */
  readonly digest: string;
  /** Path of the file that was verified. */
  readonly path: string;
  /** The file that was verified. */
  readonly file: OcflFileType;
  /** Version of the logical path, when content was verified. */
  readonly version?: string;
  /** Logical path, when content was verified. */
  readonly logicalPath?: string;
  /** Work charged while opening. */
  readonly work: FormatWorkType;
}

/** No resource ownership transfers. Sources stay valid only as long as caller-owned resources do. */
export interface OcflArchive {
  /** The parsed root inventory. */
  readonly inventory: OcflInventoryType;
  /** Files of the object that the caller supplied. */
  readonly files: readonly OcflFileType[];
  /** How the inventory compares with the supplied files. */
  readonly coverage: OcflCoverageType;
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /**
   * Lists the files in one version of the object.
   * @param version Version name, such as `v1`.
   */
  entries(version: string): readonly OcflEntryType[];
  /**
   * Returns a byte source over one file in one version. Nothing is read until you read the source.
   * @param version Version name, such as `v1`.
   * @param path Logical path of the file in that version.
   * @param options Limits and cancellation for reads through the source.
   */
  source(version: string, path: string, options?: OcflSelectOptionsType): ByteSource;
  /**
   * Reads one file in one version into memory. The bytes are not checked against the inventory; use `verifyContent` for that.
   * @param version Version name, such as `v1`.
   * @param path Logical path of the file in that version.
   * @param options Limits and cancellation for this read.
   */
  read(
    version: string,
    path: string,
    options?: OcflSelectOptionsType,
  ): Promise<{ readonly bytes: Uint8Array; readonly integrity: "none"; readonly work: FormatWorkType }>;
  /**
   * Checks the inventory file against its sidecar digest.
   * @param options Limits, cancellation and the hash functions to use.
   */
  verifyInventory(options: OcflVerifyOptionsType): Promise<OcflVerificationType>;
  /**
   * Checks one file in one version against the digest in the inventory.
   * @param version Version name, such as `v1`.
   * @param path Logical path of the file in that version.
   * @param options Limits, cancellation and the hash functions to use.
   */
  verifyContent(version: string, path: string, options: OcflVerifyOptionsType): Promise<OcflVerificationType>;
}
