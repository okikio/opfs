/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { AgeProfileSchema, AgeStanzaSchema } from "./mod.ts";
import type { ByteSource, SourceReadOptionsType } from "../../source.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** The age recipient types and limits that a reader accepts. */
export type AgeProfileType = z.infer<typeof AgeProfileSchema>;

/**
 * One recipient stanza of an age header: its type, arguments and body. The reader keeps it as written and does
 * not unwrap the file key; that needs the recipient's identity.
 */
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
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** No globals, identity files, passwords, plugins or network endpoints are discovered. */
export interface AgeOpenOptionsType extends AgeReadOptionsType {
  /** The age profile that the reader accepts. */
  readonly profile: AgeProfileType;
  /** Exactly 16 high-entropy bytes, already unwrapped by the application. Copied before other getters. */
  readonly fileKey: Uint8Array;
  /** Web Crypto implementation for the cryptographic operations. */
  readonly subtle: SubtleCrypto;
  /** ChaCha20-Poly1305 implementation for the payload chunks. */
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
  /** The header text as it is in the file. */
  readonly raw: string;
  /** Size of the header in bytes. */
  readonly bytes: number;
  /** Recipient stanzas of the header. */
  readonly stanzas: readonly AgeStanzaType[];
  /** Header MAC, Base64 encoded. */
  readonly mac: string;
}

/** Costs include reserved work, including failed requests. Provider-internal allocation is opaque. */
export interface AgeWorkType extends FormatWorkType {
  /** Payload chunks that were decrypted. */
  readonly chunks: number;
  /** Ciphertext bytes that were authenticated. */
  readonly authenticatedBytes: number;
  /** Calls to the AEAD implementation. */
  readonly nativeCalls: number;
  /** Plaintext bytes that the reader allocated. */
  readonly materializedBytes: number;
  /** Largest number of plaintext bytes that the reader held at one time. */
  readonly peakMaterializedBytes: number;
}

/**
 * Reader-owned allocation units only, not a whole-provider heap bound. These
 * exclude injected AEAD implementation scratch and native crypto internals.
 * The optional Node factory documents its additional bounded private copies.
 */
export interface AgePlanType {
  /** First plaintext byte of the range. */
  readonly offset: number;
  /** Number of plaintext bytes in the range. */
  readonly length: number;
  /** Index of the first payload chunk that the range touches. */
  readonly firstChunk: number;
  /** Number of payload chunks that the range touches. */
  readonly chunkCount: number;
  /** Source bytes that the read will request. */
  readonly sourceBytes: number;
  /** Source read operations that the read will make. */
  readonly requests: number;
  /** Bytes that the read will decrypt. */
  readonly decodedBytes: number;
  /** Bytes that the read will return. */
  readonly outputBytes: number;
  /** Ciphertext bytes that the read will authenticate. */
  readonly authenticatedBytes: number;
  /** Plaintext bytes that the read will allocate. */
  readonly materializedBytes: number;
  /** Largest number of plaintext bytes that the read will hold at one time. */
  readonly peakMaterializedBytes: number;
}

/** Plaintext bytes and the work it took to decrypt them. */
export interface AgeReadType {
  /** The plaintext bytes. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Each chunk that the range touches was authenticated. Other chunks were not checked. */
  readonly integrity: "selected-chunks-authenticated";
  /** Index of the first payload chunk that was read. */
  readonly firstChunk: number;
  /** Number of payload chunks that were read. */
  readonly chunkCount: number;
  /** Work charged by this read. */
  readonly work: AgeWorkType;
}

/**
 * The result of verifying every payload chunk of an age file. It exists only when every chunk authenticated; a
 * bad chunk throws instead.
 */
export interface AgeVerifyType {
  /** Every payload chunk was authenticated. */
  readonly integrity: "all-chunks-authenticated";
  /** Work charged by the verification. */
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
  /** The age profile of the file. */
  readonly profile: AgeProfileType;
  /** The parsed header. */
  readonly header: AgeHeaderType;
  /** Plaintext size in bytes. */
  readonly size: number;
  /** Opening authenticated the header and the final chunk. Other chunks are checked when they are read. */
  readonly integrity: "header-and-final-chunk-authenticated";
  /** The byte source of the file. */
  readonly source: AgeSource;
  /** Work charged so far by this handle. */
  readonly work: AgeWorkType;
  /** Settles when the handle is closed and its reads have stopped. */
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
