/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** Ancestor byte quotas and cancellation remain authoritative on derived payload sources. */
export interface McapCallOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Implementation safety policies, separate from the format's uint64 address space. */
export interface McapOpenOptionsType extends McapCallOptionsType {
  /** MCAP profile that the reader supports. */
  readonly profile: "mcap0-uncompressed";
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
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
  /** Schema ID. */
  readonly id: number;
  /** Schema name. */
  readonly name: string;
  /** Schema encoding, such as `protobuf`. */
  readonly encoding: string;
  /** Schema bytes, as stored. */
  readonly data: Uint8Array;
}

/** Literal topics and metadata do not imply paths, HTML or URLs to fetch. */
export interface McapChannelType {
  /** Channel ID. */
  readonly id: number;
  /** ID of the schema of the channel, or `0` for no schema. */
  readonly schemaId: number;
  /** Topic of the channel. */
  readonly topic: string;
  /** Message encoding of the channel. */
  readonly encoding: string;
  /** Metadata of the channel. */
  readonly metadata: Readonly<Record<string, string>>;
}

/** id is a snapshot-local ordinal; sequence is the independent writer's sequence field. */
export interface McapMessageType {
  /** Position of the message in the file, from 0. */
  readonly id: number;
  /** ID of the channel of the message. */
  readonly channelId: number;
  /** Sequence number from the message record. */
  readonly sequence: number;
  /** Log time, in nanoseconds. */
  readonly logTime: bigint;
  /** Publish time, in nanoseconds. */
  readonly publishTime: bigint;
  /** Size of the message data in bytes. */
  readonly size: number;
  /** ID of the chunk that holds the message, when it is in a chunk. */
  readonly chunkId?: number;
}

/** Stored attachment names remain metadata, never traversal instructions. */
export interface McapAttachmentType {
  /** Position of the attachment in the file, from 0. */
  readonly id: number;
  /** Attachment name. */
  readonly name: string;
  /** Media type of the attachment. */
  readonly mediaType: string;
  /** Log time, in nanoseconds. */
  readonly logTime: bigint;
  /** Creation time, in nanoseconds. */
  readonly createTime: bigint;
  /** Size of the attachment data in bytes. */
  readonly size: number;
}

/** Each successful check names exactly the bytes it covers; CRC is not authentication. */
export interface McapIntegrityType {
  /** What the CRC covers. */
  readonly scope: "summary" | "data" | "chunk" | "attachment";
  /** Result of the CRC check. */
  readonly status: "verified" | "pending" | "not-provided";
  /** ID of the chunk or attachment, for those scopes. */
  readonly id?: number;
}

/** Count source work, retained metadata and framing independently. */
export interface McapWorkType extends FormatWorkType {
  /** Metadata bytes that were read. */
  readonly metadataBytes: number;
  /** Records that were visited. */
  readonly records: number;
}

/** Physical-order pagination can return an empty page with a continuing cursor. */
export interface McapPageOptionsType extends McapCallOptionsType {
  /** Position from an earlier page. Absent starts at the first message. */
  readonly cursor?: number;
  /** Largest number of messages on one page. */
  readonly limit?: number;
  /** Largest number of messages to examine for one page. */
  readonly maxScanned?: number;
  /** Return only messages of this channel. */
  readonly channelId?: number;
  /** Return only messages with this log time or later. */
  readonly startLogTime?: bigint;
  /** Return only messages with a log time before this value. */
  readonly endLogTime?: bigint;
}

/** Scan count is independent of returned message count, including sparse filters. */
export interface McapPageType {
  /** Messages of this page. */
  readonly messages: readonly McapMessageType[];
  /** Messages that were examined. */
  readonly scanned: number;
  /** Position of the next page. Absent when no messages follow. */
  readonly cursor?: number;
}

/** A selected read validates its whole containing CRC unit by default, if a CRC exists. */
export interface McapReadOptionsType extends McapCallOptionsType {
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Check the CRC of the data or chunk that holds the message. */
  readonly verify?: boolean;
}

/** Returned bytes are owned. Work includes whole-unit checks, not only the selected interval. */
export interface McapReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Result of the CRC check. */
  readonly integrity: McapIntegrityType;
  /** Work charged by this read. */
  readonly work: McapWorkType;
}

/** Explicit check scopes never imply that optional indexes or application payloads are semantically valid. */
export interface McapVerifyOptionsType extends McapCallOptionsType {
  /** What to verify. */
  readonly scope: "summary" | "data" | "chunk" | "attachment";
  /** ID of the chunk or attachment, for those scopes. */
  readonly id?: number;
}

/** Complete physical message enumeration within this profile, not full MCAP conformance. */
export interface McapFile {
  /** MCAP profile that the reader supports. */
  readonly profile: "mcap0-uncompressed";
  /** Library name from the header. */
  readonly library: string;
  /** Profile name from the header. */
  readonly recordingProfile: string;
  /** Number of messages. */
  readonly messageCount: number;
  /** Number of chunks. */
  readonly chunkCount: number;
  /** Work charged while opening. */
  readonly work: McapWorkType;
  /** Result of the summary CRC check. */
  readonly integrity: McapIntegrityType;
  /** Optional index/statistics payloads remain unexamined. */ readonly diagnostics: readonly string[];
  /** Records that the reader does not know, with their opcode and location. */
  readonly opaque: readonly { readonly opcode: number; readonly offset: number; readonly size: number }[];
  /** Schemas of the file. */
  readonly schemas: readonly McapSchemaType[];
  /** Channels of the file. */
  readonly channels: readonly McapChannelType[];
  /** Attachments of the file. */
  readonly attachments: readonly McapAttachmentType[];
  /** Metadata records of the file. */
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
