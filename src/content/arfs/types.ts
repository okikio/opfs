/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Tags are already decoded caller assertions, not verified transaction headers. */
export interface ArfsTagType {
  readonly name: string;
  readonly value: string;
}

/** The caller selects exactly one metadata revision for each logical entity. Sources are borrowed. */
export interface ArfsMetadataInputType {
  readonly transactionId: string;
  readonly owner: string;
  readonly tags: readonly ArfsTagType[];
  readonly source: ByteSource;
}

/** Explicit selected data binding. Supplying an ID asserts provenance; it does not authenticate the bytes. */
export interface ArfsDataInputType {
  readonly transactionId: string;
  readonly source: ByteSource;
}

/** Only this inventory is inspected. Neither discovery nor revision selection occurs. */
export interface ArfsInputType {
  readonly drive: ArfsMetadataInputType;
  readonly entities: readonly ArfsMetadataInputType[];
}

/** Local safety policies, not Arweave provider maxima. Opening limits remain lifetime authority. */
export interface ArfsOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
  /** Per metadata source: default 1 MiB, hard 4 MiB. */ readonly maxMetadataBytes?: number;
  /** All raw metadata bytes: default 16 MiB, hard 64 MiB. */ readonly maxTotalMetadataBytes?: number;
  /** Selected non-drive entities: default 10000, hard 65536. */ readonly maxEntities?: number;
  /** Retained raw text, tags and index estimate: default 16 MiB, hard 64 MiB; not a JS heap guarantee. */ readonly maxIndexBytes?:
    number;
  /** Per entity: default 64, hard 256. */ readonly maxTags?: number;
  /** Per decoded tag field: default 4096 UTF8 bytes, hard 65536. */ readonly maxTagBytes?: number;
  /** Aggregate decoded tag bytes per entity: default 16384, hard 65536. */ readonly maxTagTotalBytes?: number;
  /** UTF8 literal display names: default 4096 bytes, hard 65536. Names are never paths. */ readonly maxNameBytes?:
    number;
  /** Default 16, hard 64. */ readonly maxJsonDepth?: number;
  /** JSON values and keys per metadata document: default 100000, hard 1000000. */ readonly maxJsonTokens?: number;
}

/** A later call narrows opening authority. It cannot replace the opening signal or ledger. */
export interface ArfsCallOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Buffered exact range; remaining file by default. Returned allocation hard ceiling is 16 MiB. */
export interface ArfsReadOptionsType extends ArfsCallOptionsType {
  readonly offset?: number;
  readonly length?: number;
}

/** Exact selected range. No signature, chain inclusion or data-root check has occurred. */
export interface ArfsReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "caller-supplied-data";
  readonly scope: "selected-file-range";
  readonly work: FormatWorkType;
}

/** Immutable metadata copies retain raw authority for inspection, including original UUID spelling. */
export interface ArfsEntityType {
  readonly kind: "drive" | "folder" | "file";
  /** UUID normalized to lowercase for logical equality. Raw UUID tags remain in tags. */ readonly id: string;
  readonly driveId: string;
  readonly transactionId: string;
  readonly owner: string;
  readonly name: string;
  readonly parentId?: string;
  readonly isHidden: boolean;
  /** Seconds since Unix epoch; does not establish revision order. */ readonly unixTime: number;
  readonly tags: readonly ArfsTagType[];
  /** Full strict UTF8 JSON, including inert unknown fields. */ readonly metadataJson: string;
  /** Captured evidence for these bytes, not proof of signed transaction identity. */
  readonly metadataSource: {
    readonly size: number;
    readonly identity: string;
    readonly stability: "immutable" | "provider" | "caller";
  };
}

/** Drive root identity is a logical folder UUID, not a transaction ID. */
export interface ArfsDriveType extends ArfsEntityType {
  readonly kind: "drive";
  readonly rootFolderId: string;
}

/** Literal folder identity; no host directory or path is created. */
export interface ArfsFolderType extends ArfsEntityType {
  readonly kind: "folder";
}

/** Public file metadata may pin another owner's data. All data acquisition remains explicit. */
export interface ArfsFile extends ArfsEntityType {
  readonly kind: "file";
  readonly size: number;
  readonly dataTxId: string;
  readonly dataContentType: string;
  /** Milliseconds since Unix epoch. */ readonly lastModifiedDate: number;
  readonly pinnedDataOwner?: string;
  /**
   * Reads the file's data and checks it against the file's metadata.
   * @param data Where to read the data transaction from.
   * @param options Limits and cancellation for this read.
   */
  read(data: ArfsDataInputType, options?: ArfsReadOptionsType): Promise<ArfsReadType>;
  /** Borrow the explicitly supplied data source. No acquisition occurs until its read method is called. */
  source(data: ArfsDataInputType, options?: ArfsCallOptionsType): ByteSource;
}

/** Missing references describe this supplied subset, not absence from Arweave. */
export interface ArfsIssueType {
  readonly code: "missing-root-folder" | "missing-parent";
  readonly id: string;
}

/** Supplied selected revisions only; no latest-state, complete-drive or universal ArFS reader claim. */
export interface ArfsView {
  readonly profile: "public-0.15";
  readonly scope: "supplied-selected-revisions";
  readonly integrity: "caller-supplied-metadata";
  readonly drive: ArfsDriveType;
  readonly entities: readonly (ArfsFolderType | ArfsFile)[];
  readonly issues: readonly ArfsIssueType[];
  readonly work: FormatWorkType;
  /** Literal normalized UUID lookup; missing selected revisions throw. */ file(id: string): ArfsFile;
  /** Hidden children are included: visibility is application policy. No target data is read. */
  list(
    folderId: string,
  ): { readonly scope: "supplied-selected-revisions"; readonly entries: readonly (ArfsFolderType | ArfsFile)[] };
}
