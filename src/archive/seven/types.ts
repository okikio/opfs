/**
 * Coder, folder, entry and option types for the 7-Zip reader.
 *
 * @module
 */
import type { LzmaLimitsType } from "../../codec/lzma/mod.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Method and properties are inert hex metadata; no codec is loaded or invoked. */
export interface SevenCoderType {
  /** Coder method ID, as hexadecimal text. */
  readonly method: string;
  /** Coder properties, as hexadecimal text. */
  readonly properties: string;
}

/** Physical packed extent and its optional packed-byte CRC, never a decoded checksum. */
export interface SevenPackType {
  /** Position of the pack stream, from 0. */
  readonly id: number;
  /** Byte offset of the pack stream in the archive. */
  readonly offset: number;
  /** Size of the pack stream in bytes. */
  readonly size: number;
  /** CRC-32 of the pack stream, when the archive gives one. */
  readonly crc?: number;
}

/** A folder is one coder graph, not a pathname directory. Only validated linear graphs are indexed. */
export interface SevenFolderType {
  /** Position of the folder, from 0. */
  readonly id: number;
  /** Coders of the folder, in order. */
  readonly coders: readonly SevenCoderType[];
  /** Unpacked size of the folder in bytes. */
  readonly size: number;
  /** Index of the first pack stream of the folder. */
  readonly packId: number;
  /** Number of files in the folder. */
  readonly substreams: number;
  /** True when the folder holds more than one file. */
  readonly solid: boolean;
  /** True when a coder is encryption, `"unknown"` when the reader cannot tell. */
  readonly encrypted: boolean | "unknown";
  /** True when this reader can decode the folder. */
  readonly readable: boolean;
  /** CRC-32 of the unpacked folder, when the archive gives one. */
  readonly crc?: number;
}

/** Archive-order record; names remain untrusted and duplicate names retain distinct IDs. */
export interface SevenEntryType {
  /** Position of the entry in the file, from 0. It is unique in one opened file. */
  readonly id: number;
  /** Entry name, as stored. */
  readonly name: string;
  /** Entry type. `anti` marks a file that an update removed. */
  readonly kind: "file" | "directory" | "symbolic-link" | "special" | "anti";
  /** Unpacked size in bytes. */
  readonly size: number;
  /** True when this reader can return the entry data. */
  readonly readable: boolean;
  /** Index of the folder that holds the data. */
  readonly folderId?: number;
  /** Offset of the data in the unpacked folder. */
  readonly folderOffset?: number;
  /** CRC-32 of the data, when the archive gives one. */
  readonly crc?: number;
  /** A single-substream folder can supply its CRC instead of an independent file digest. */
  readonly crcSource?: "substream" | "folder";
  /** Windows file attributes, when the archive gives them. */
  readonly attributes?: number;
  /** Raw Windows FILETIME units: 100 ns since 1601-01-01 UTC. Not Unix milliseconds. */
  readonly mtime?: bigint;
}

/** Codec allocation/CPU limits apply independently to each header/member decode; archive ledgers aggregate bytes. */
export type SevenLzmaOptionsType = Pick<
  LzmaLimitsType,
  "maxDictionaryBytes" | "maxMemoryBytes" | "maxDecisions" | "maxSteps" | "maxChunks" | "inputChunkBytes" | "yield"
>;

/** Finite index admission. No decoder, registry or source lifetime is acquired. */
export interface SevenOpenOptionsType extends FormatLimitsType {
  /** Defaults match the bounded LZMA engine; opening policy is inherited by member reads. */
  readonly lzma?: SevenLzmaOptionsType;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** Signature/next-header bytes plus admitted string copies. Default 8 MiB; not a JS heap bound. */
  readonly maxHeaderBytes?: number;
  /** Maximum materialized file records. Default 100,000. */
  readonly maxEntries?: number;
  /** Maximum coder graphs. Default 4096. */
  readonly maxFolders?: number;
  /** Aggregate coders across folders. Default 4096. */
  readonly maxCoders?: number;
  /** Aggregate packed and unpacked substream records. Default 100,000. */
  readonly maxStreams?: number;
  /** Aggregate length-delimited property records. Default 100,000. */
  readonly maxProperties?: number;
  /** UTF-16LE bytes per name including NUL. Default 64 KiB. */
  readonly maxNameBytes?: number;
  /** Explicitly accept a source with no stability declaration. Default false; identity is insufficient. */
  readonly allowUnverifiedSource?: boolean;
}

/** Selected output range with independent work limits; verification can scan the whole file. */
export interface SevenReadOptionsType extends FormatLimitsType {
  /** Override inherited codec limits for this decode, without replacing aggregate byte ownership. */
  readonly lzma?: SevenLzmaOptionsType;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
  /** First byte to read, relative to the start of the selected data. Default `0`. */
  readonly offset?: number;
  /** Number of bytes to read. Default: to the end of the selected data. */
  readonly length?: number;
  /** Default true; compressed reads drain and validate the complete selected member, including present CRCs. */
  readonly verify?: boolean;
}

/** Checks retain packed-byte versus decoded-byte scopes; CRC is never authentication. */
export interface SevenCheckType {
  /** What the CRC-32 covers: a pack stream, a folder or one file. */
  readonly scope: "pack" | "folder" | "substream";
  /** Expected CRC-32. */
  readonly crc: number;
  /** `crc32-verified` after the check, `pending` before it. */
  readonly status: "crc32-verified" | "pending";
}

/** Owned selected bytes and explicit checksum evidence; CRC is not authentication. */
export interface SevenReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** `crc32-verified` when every check of the read passed, `pending` for a partial read, `none` when no CRC applies. */
  readonly integrity: "crc32-verified" | "pending" | "none";
  /** CRC checks that apply to the read. */
  readonly checks: readonly SevenCheckType[];
  /** Present for a decoded compressed member; a prefix has no complete terminal evidence. */
  readonly decoding?: "complete" | "prefix";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Immutable index over a borrowed replayable source. No file is extracted or source closed. */
export interface SevenArchive {
  /** Entries in the order of the file. */
  readonly entries: readonly SevenEntryType[];
  /** Folders in archive order. */
  readonly folders: readonly SevenFolderType[];
  /** Pack streams in archive order. */
  readonly packs: readonly SevenPackType[];
  /** Header CRC evidence is mandatory and distinct from payload checks or authentication. */
  readonly headers: {
    readonly start: "crc32-verified";
    readonly next: "crc32-verified";
    /** Present only after decoding an encoded header; these checks describe metadata, not file payloads. */
    readonly decoded?: {
      readonly method: string;
      readonly integrity: "crc32-verified";
      readonly checks: readonly SevenCheckType[];
    };
  };
  /** Work charged while opening. */
  readonly work: FormatWorkType;
  /** Identity and stability of the byte source that the reader uses. */
  readonly source: {
    readonly identity?: string;
    readonly stability: "immutable" | "provider" | "caller" | "unverified";
  };
  /** Read a regular supported single-substream/empty file by ID; absent CRCs report none, unchecked present CRCs pending. */
  read(id: number, options?: SevenReadOptionsType): Promise<SevenReadType>;
}
