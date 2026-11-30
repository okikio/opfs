/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ArrowFieldType, ArrowMetadataLimitsType, ArrowSchemaType } from "./schema.ts";
import type { ArrowColumnLimitsType, ArrowColumnType } from "./columns.ts";

/**
 * Safety limits apply across opening and all reads from the returned dataset.
 * The source and its resources remain caller-owned. Metadata/column limits are
 * implementation policy, independent of Arrow's format limits.
 */
export interface ArrowOpenOptionsType
  extends FormatLimitsType, ArrowMetadataLimitsType, Omit<ArrowColumnLimitsType, "columns"> {
  /** Borrowed signal for opening and every later read; abort never closes the source. */
  readonly signal?: AbortSignal;
  /** Default: 8 MiB per footer or message, including metadata padding. */
  readonly maxMetadataBytes?: number;
  /** Default: false. An identity string alone does not prove stable replay. */
  readonly allowUnverifiedSource?: boolean;
}

/** One read returns a complete selected column batch; there is no scalar-row seek. */
export interface ArrowReadOptionsType {
  /** Additional cancellation for this read; the opening signal remains authoritative. */
  readonly signal?: AbortSignal;
}

/** An indexed range, not proof that its message or payload has been read. */
export interface ArrowBatchIndexType {
  /** Zero-based ordinal in the footer, separate from any column ordinal. */
  readonly id: number;
  /** Physical source position of the eight-byte message prefix. */
  readonly offset: number;
  /** Prefix plus padded FlatBuffer bytes; bodies are counted separately. */
  readonly metadataBytes: number;
  /** Declared padded body length; unread body bytes are not verified. */
  readonly bodyBytes: number;
}

/**
 * Owned column values remain stable after later reads. Only selected payloads
 * are validated; Arrow IPC supplies no checksum or authentication for them.
 */
export interface ArrowReadType {
  /** Zero-based record-batch ordinal. */
  readonly batch: number;
  /** Complete row count of each returned column, including null slots. */
  readonly rows: number;
  /** Owned outputs in the caller's requested ordinal order. */
  readonly columns: readonly ArrowColumnType[];
  /** IPC has no content checksum or authentication in this profile. */
  readonly integrity: "none";
  /** Excluded payloads are unread or uninterpreted; their metadata was checked. */
  readonly scope: "selected-columns";
  /** Output bytes are conservative admitted storage, including string allowances. */
  readonly work: FormatWorkType;
}

/**
 * A borrowed range reader. Opening compares embedded/footer schemas and checks
 * every indexed extent. It does not inspect unselected batch messages or bodies.
 * No connection, mount, worker or disposal operation is created.
 */
export interface ArrowDataset {
  /** Immutable schema fields; names can repeat, so reads use ordinals. */
  readonly columns: readonly ArrowFieldType[];
  /** Immutable footer geometry, without an all-message or all-payload claim. */
  readonly batches: readonly ArrowBatchIndexType[];
  /** No content checksum or authentication was established by opening. */
  readonly integrity: "none";
  /** Opening checks the footer index and matching embedded/footer schemas only. */
  readonly scope: "footer-and-schema";
  /** Frozen opening work; later reads report their own work. */
  readonly work: FormatWorkType;
  /** Decode complete selected columns after admitting all metadata in that batch. */
  read(batch: number, columns: readonly number[], options?: ArrowReadOptionsType): Promise<ArrowReadType>;
}

/** A stream's limits cover its entire iteration, including batches the caller retains. */
export interface ArrowStreamOptionsType extends Omit<ArrowOpenOptionsType, "allowUnverifiedSource"> {
  /** Distinct column ordinals; omission selects all, while [] selects none. */
  readonly columns?: readonly number[];
  /** Default: 64 KiB per incoming chunk. Oversized chunks are refused before copying. */
  readonly maxChunkBytes?: number;
}

/** Each yielded batch carries the admitted schema and cumulative stream work. */
export interface ArrowStreamBatchType extends Omit<ArrowReadType, "batch"> {
  /** Zero-based position among record-batch messages, excluding the schema. */
  readonly batch: number;
  /** Immutable shared schema; custom metadata remains ordered opaque data. */
  readonly schema: ArrowSchemaType;
}
