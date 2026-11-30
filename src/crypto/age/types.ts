/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { AgeProfileSchema, AgeStanzaSchema } from "./mod.ts";
import type { ByteSource, SourceReadOptionsType } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** The age recipient types and limits that a reader accepts. */
export type AgeProfileType = z.infer<typeof AgeProfileSchema>;

/** One recipient stanza from an age header. */
export type AgeStanzaType = z.infer<typeof AgeStanzaSchema>;

/**
 * Borrowed authenticated-decryption capability for one IETF ChaCha20-Poly1305 unit.
 *
 * Key/nonce/sealed inputs are private per-call copies. Associated data is empty.
 * The provider must authenticate before resolving. A failed authentication
 * barrier rejects with AgeError("authentication", a sanitized message). Other
 * capability/provider failures retain their original reasons; the reader does
 * not classify them by names or messages. Its returned bytes remain
 * provider-owned; the reader admits their native extent and takes a private copy.
 * The interface and copying cannot prove that a provider performs cryptography.
 */
export interface AgeAead {
  /** Decrypts and authenticates one ChaCha20-Poly1305 payload chunk. */
  decrypt(
    key: Uint8Array<ArrayBuffer>,
    nonce: Uint8Array<ArrayBuffer>,
    sealed: Uint8Array<ArrayBuffer>,
    options?: SourceReadOptionsType,
  ): Promise<Uint8Array>;
}

/** Limits and cancellation for reading plaintext from an age file. */
export interface AgeReadOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** No globals, identity files, passwords, plugins or network endpoints are discovered. */
export interface AgeOpenOptionsType extends AgeReadOptionsType {
  readonly profile: AgeProfileType;
  /** Exactly 16 high-entropy bytes, already unwrapped by the application. Copied before other getters. */
  readonly fileKey: Uint8Array;
  readonly subtle: SubtleCrypto;
  readonly aead: AgeAead;
  /** Original header including LF framing: default 64 KiB; hard ceiling 2 MiB. */
  readonly maxHeaderBytes?: number;
  /** Default 256; hard ceiling 1024. Unknown stanza types remain opaque. */
  readonly maxStanzas?: number;
  /** Type plus arguments: default 64; hard ceiling 256. */
  readonly maxTokens?: number;
  /** One visible ASCII token: default 1024 bytes; hard ceiling 8192. */
  readonly maxTokenBytes?: number;
  /** Decoded extent of one opaque stanza body: default 64 KiB; hard ceiling 1 MiB. */
  readonly maxBodyBytes?: number;
  /** Logical payload size: default and implementation ceiling 1 TiB. */
  readonly maxPlaintextBytes?: number;
  /** One returned interval: default 1 MiB; hard ceiling 32 MiB. */
  readonly maxReadBytes?: number;
  /** Authenticated covering units per range: default 1024; hard ceiling 16384. */
  readonly maxChunks?: number;
  /** Whole verification units: default 16384; hard ceiling 16777216. */
  readonly maxVerifyChunks?: number;
  /** Reader-owned materialization units: default 96 MiB; hard ceiling 256 MiB. Excludes provider scratch and native heap. */
  readonly maxMemoryBytes?: number;
}

/** Original header bytes are authenticated without serialization or normalization. */
export interface AgeHeaderType {
  readonly raw: string;
  readonly bytes: number;
  readonly stanzas: readonly AgeStanzaType[];
  readonly mac: string;
}

/** Costs include reserved work, including failed requests. Provider-internal allocation is opaque. */
export interface AgeWorkType extends FormatWorkType {
  readonly chunks: number;
  readonly authenticatedBytes: number;
  readonly nativeCalls: number;
  readonly materializedBytes: number;
  readonly peakMaterializedBytes: number;
}

/**
 * Reader-owned allocation units only, not a whole-provider heap bound. These
 * exclude injected AEAD implementation scratch and native crypto internals.
 * The optional Node factory documents its additional bounded private copies.
 */
export interface AgePlanType {
  readonly offset: number;
  readonly length: number;
  readonly firstChunk: number;
  readonly chunkCount: number;
  readonly sourceBytes: number;
  readonly requests: number;
  readonly decodedBytes: number;
  readonly outputBytes: number;
  readonly authenticatedBytes: number;
  readonly materializedBytes: number;
  readonly peakMaterializedBytes: number;
}

/** Plaintext bytes and the work it took to decrypt them. */
export interface AgeReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "selected-chunks-authenticated";
  readonly firstChunk: number;
  readonly chunkCount: number;
  readonly work: AgeWorkType;
}

/** The result of checking every payload chunk. */
export interface AgeVerifyType {
  readonly integrity: "all-chunks-authenticated";
  readonly work: AgeWorkType;
}

/** Borrow only while its opening owner is alive; returned copies belong to the caller. */
export interface AgeSource extends ByteSource {
  /**
   * Reads ciphertext bytes from the underlying file.
   * @param offset Byte offset in the ciphertext.
   * @param length Number of bytes to read.
   * @param options Limits and cancellation.
   */
  read(offset: number, length: number, options?: AgeReadOptionsType): Promise<Uint8Array>;
}

/**
 * Opening authenticates the header and final unit, not skipped intermediate units.
 *
 * Only one operation may run at once; overlapping calls reject rather than queue.
 * cancel() returns promptly. closed joins borrowed callbacks and retains late
 * failures; a callback must not await closed while it owns the callback being
 * joined. Disposal is cancel followed by that join. Keys/scratch are cleared
 * best-effort; JavaScript cannot guarantee erasure of native/JIT/GC copies.
 */
export interface AgeOpened extends AsyncDisposable {
  readonly profile: AgeProfileType;
  readonly header: AgeHeaderType;
  readonly size: number;
  readonly integrity: "header-and-final-chunk-authenticated";
  readonly source: AgeSource;
  readonly work: AgeWorkType;
  readonly closed: Promise<void>;
  /**
   * Returns which payload chunks a plaintext range needs, without reading them.
   * @param offset Byte offset in the plaintext.
   * @param length Number of plaintext bytes.
   */
  plan(offset: number, length: number): AgePlanType;
  /**
   * Decrypts and authenticates a plaintext range.
   * @param offset Byte offset in the plaintext.
   * @param length Number of plaintext bytes.
   * @param options Limits and cancellation.
   */
  read(offset: number, length: number, options?: AgeReadOptionsType): Promise<AgeReadType>;
  /**
   * Decrypts and authenticates every chunk without keeping the plaintext.
   * @param options Limits and cancellation.
   */
  verify(options?: AgeReadOptionsType): Promise<AgeVerifyType>;
  /**
   * Stops the current operation. Returns at once.
   * @param reason Why the operation stopped.
   */
  cancel(reason?: unknown): void;
  /** Cancels any operation, waits for borrowed callbacks to finish, and clears keys as far as JavaScript allows. */
  dispose(): Promise<void>;
}
