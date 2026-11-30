/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Ancestor byte quotas and cancellation remain authoritative on derived payload sources. */
export interface McapCallOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Implementation safety policies, separate from the format's uint64 address space. */
export interface McapOpenOptionsType extends McapCallOptionsType {
  readonly profile: "mcap0-uncompressed";
  readonly allowUnverifiedSource?: boolean;
  /** Retained messages: default 100,000; hard 1,000,000. */ readonly maxMessages?: number;
  /** Physical and nested record visits: default 1,000,000; hard 4,000,000. */ readonly maxRecords?: number;
  /** Metadata and descriptor reservation: default 8 MiB; hard 64 MiB. */ readonly maxMetadataBytes?: number;
  /** One schema's opaque bytes: default 1 MiB; hard 8 MiB. */ readonly maxSchemaBytes?: number;
  /** One UTF8 field: default 64 KiB; hard 1 MiB. */ readonly maxStringBytes?: number;
  /** One metadata map: default 4096 entries; hard 65536. */ readonly maxMapEntries?: number;
  /** One uncompressed chunk extent: default 64 MiB; hard 256 MiB. */ readonly maxChunkBytes?: number;
  /** A whole checked CRC unit: default 64 MiB; hard 256 MiB. */ readonly maxVerifyBytes?: number;
  /** One returned payload interval: default 8 MiB; hard 64 MiB. */ readonly maxReadBytes?: number;
  /** Validate an available summary CRC on opening; default true. */ readonly verifySummary?: boolean;
}

/** Schema bytes are opaque; no executable or serialization decoder is acquired. */
export interface McapSchemaType {
  readonly id: number;
  readonly name: string;
  readonly encoding: string;
  readonly data: Uint8Array;
}

/** Literal topics and metadata do not imply paths, HTML or URLs to fetch. */
export interface McapChannelType {
  readonly id: number;
  readonly schemaId: number;
  readonly topic: string;
  readonly encoding: string;
  readonly metadata: Readonly<Record<string, string>>;
}

/** id is a snapshot-local ordinal; sequence is the independent writer's sequence field. */
export interface McapMessageType {
  readonly id: number;
  readonly channelId: number;
  readonly sequence: number;
  readonly logTime: bigint;
  readonly publishTime: bigint;
  readonly size: number;
  readonly chunkId?: number;
}

/** Stored attachment names remain metadata, never traversal instructions. */
export interface McapAttachmentType {
  readonly id: number;
  readonly name: string;
  readonly mediaType: string;
  readonly logTime: bigint;
  readonly createTime: bigint;
  readonly size: number;
}

/** Each successful check names exactly the bytes it covers; CRC is not authentication. */
export interface McapIntegrityType {
  readonly scope: "summary" | "data" | "chunk" | "attachment";
  readonly status: "verified" | "pending" | "not-provided";
  readonly id?: number;
}

/** Count source work, retained metadata and framing independently. */
export interface McapWorkType extends FormatWorkType {
  readonly metadataBytes: number;
  readonly records: number;
}

/** Physical-order pagination can return an empty page with a continuing cursor. */
export interface McapPageOptionsType extends McapCallOptionsType {
  readonly cursor?: number;
  readonly limit?: number;
  readonly maxScanned?: number;
  readonly channelId?: number;
  readonly startLogTime?: bigint;
  readonly endLogTime?: bigint;
}

/** Scan count is independent of returned message count, including sparse filters. */
export interface McapPageType {
  readonly messages: readonly McapMessageType[];
  readonly scanned: number;
  readonly cursor?: number;
}

/** A selected read validates its whole containing CRC unit by default, if a CRC exists. */
export interface McapReadOptionsType extends McapCallOptionsType {
  readonly offset?: number;
  readonly length?: number;
  readonly verify?: boolean;
}

/** Returned bytes are owned. Work includes whole-unit checks, not only the selected interval. */
export interface McapReadType {
  readonly bytes: Uint8Array;
  readonly integrity: McapIntegrityType;
  readonly work: McapWorkType;
}

/** Explicit check scopes never imply that optional indexes or application payloads are semantically valid. */
export interface McapVerifyOptionsType extends McapCallOptionsType {
  readonly scope: "summary" | "data" | "chunk" | "attachment";
  readonly id?: number;
}

/** Complete physical message enumeration within this profile, not full MCAP conformance. */
export interface McapFile {
  readonly profile: "mcap0-uncompressed";
  readonly library: string;
  readonly recordingProfile: string;
  readonly messageCount: number;
  readonly chunkCount: number;
  readonly work: McapWorkType;
  readonly integrity: McapIntegrityType;
  /** Optional index/statistics payloads remain unexamined. */ readonly diagnostics: readonly string[];
  readonly opaque: readonly { readonly opcode: number; readonly offset: number; readonly size: number }[];
  readonly schemas: readonly McapSchemaType[];
  readonly channels: readonly McapChannelType[];
  readonly attachments: readonly McapAttachmentType[];
  readonly metadata: readonly { readonly name: string; readonly values: Readonly<Record<string, string>> }[];
  /**
   * Returns one page of message entries from the index.
   * @param options Page size and cursor.
   */
  messages(options?: McapPageOptionsType): McapPageType;
  /**
   * Reads the payload of message `id`.
   * @param id Message ID from the index.
   * @param options Limits and cancellation.
   */
  read(id: number, options?: McapReadOptionsType): Promise<McapReadType>;
  /**
   * Reads the data of attachment `id`.
   * @param id Attachment ID from the index.
   * @param options Limits and cancellation.
   */
  readAttachment(id: number, options?: McapReadOptionsType): Promise<McapReadType>;
  /** A physical payload view carries no implicit CRC verification. */ source(
    id: number,
    options?: McapCallOptionsType,
  ): ByteSource;
  /**
   * Returns a byte source over the data of attachment `id`. The CRC is not checked.
   * @param id Attachment ID from the index.
   * @param options Limits and cancellation.
   */
  attachmentSource(id: number, options?: McapCallOptionsType): ByteSource;
  /**
   * Checks the CRCs that the file carries for one scope.
   * @param options The scope (summary, data, one chunk or one attachment), the chunk or attachment `id`, limits and cancellation.
   */
  verify(
    options: McapVerifyOptionsType,
  ): Promise<{ readonly integrity: McapIntegrityType; readonly work: McapWorkType }>;
}
