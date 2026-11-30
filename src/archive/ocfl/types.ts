/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { OcflInventoryType } from "./mod.ts";

/** Literal object-relative paths; the reader never discovers files or follows links. */
export interface OcflInputType {
  readonly path: string;
  readonly source: ByteSource;
}

/** Source evidence applies to one physical file, not an atomic snapshot of the object. */
export interface OcflFileType {
  readonly path: string;
  readonly size: number;
  readonly identity?: string;
  readonly stability: "immutable" | "provider" | "caller" | "unverified";
}

/** Logical state and physical copies are separate. The manifest array has no preferred replica. */
export interface OcflEntryType {
  readonly version: string;
  readonly path: string;
  readonly digest: string;
  readonly copies: readonly { readonly path: string; readonly file?: OcflFileType }[];
}

/** These diagnostics cover supplied files only. Historical inventories remain unexamined. */
export interface OcflCoverageType {
  readonly scope: "supplied-object-files";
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
  readonly headInventory: "equal" | "missing" | "different";
  readonly historicalInventories: "unexamined";
}

/** Ceilings are reader policy, not OCFL format limits. All counts are finite safe integers. */
export interface OcflOpenOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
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
  readonly contentPath?: string;
  readonly signal?: AbortSignal;
}

/** Whole-buffer WebCrypto is deliberately bounded, not presented as a streaming hash. */
export interface OcflVerifyOptionsType extends OcflSelectOptionsType {
  readonly subtle: Pick<SubtleCrypto, "digest">;
  /** Default 1 MiB, hard 16 MiB per verification. */ readonly maxVerifyBytes?: number;
}

/** Verification concerns exact cached inventory bytes or one selected physical content copy. */
export interface OcflVerificationType {
  readonly scope: "inventory-digest" | "selected-content";
  readonly algorithm: "sha256" | "sha512";
  readonly digest: string;
  readonly path: string;
  readonly file: OcflFileType;
  readonly version?: string;
  readonly logicalPath?: string;
  readonly work: FormatWorkType;
}

/** No resource ownership transfers. Sources stay valid only as long as caller-owned resources do. */
export interface OcflArchive {
  readonly inventory: OcflInventoryType;
  readonly files: readonly OcflFileType[];
  readonly coverage: OcflCoverageType;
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
