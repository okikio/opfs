/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { JweProfileSchema, JweProtectedSchema } from "./mod.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/**
 * The JWE form a reader accepts: compact serialization with direct AES-GCM keys, as `jwe-compact-dir-a128gcm` or
 * `jwe-compact-dir-a256gcm`. A token in any other form is refused.
 */
export type JweProfileType = z.infer<typeof JweProfileSchema>;

/**
 * The checked protected header of a JWE: `alg: "dir"`, `enc` (A128GCM or A256GCM) and the optional `kid`,
 * `typ` and `cty`.
 */
export type JweProtectedType = z.infer<typeof JweProtectedSchema>;

/** Only high-entropy direct AES keys; no password derivation or key resolution occurs. */
export type JweKeyType = Uint8Array | CryptoKey;

/**
 * Limits and cancellation for reading JWE plaintext. The caller keeps the signal.
 */
export interface JweReadOptionsType extends FormatLimitsType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Cryptography and input remain borrowed; opening owns one bounded plaintext snapshot. */
export interface JweOpenOptionsType extends JweReadOptionsType {
  /** The JWE profile that the reader accepts. */
  readonly profile: JweProfileType;
  /** The direct AES content key. */
  readonly key: JweKeyType;
  /** Web Crypto implementation for the cryptographic operations. */
  readonly subtle: SubtleCrypto;
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
  /** Complete compact ASCII input: default 12 MiB; hard ceiling 48 MiB. */ readonly maxEnvelopeBytes?: number;
  /** Complete plaintext snapshot: default 8 MiB; hard ceiling 32 MiB. */ readonly maxPlaintextBytes?: number;
  /** Decoded protected header: default 8 KiB; hard ceiling 64 KiB. */ readonly maxHeaderBytes?: number;
  /** Header JSON depth: default 8; hard ceiling 16. */ readonly maxHeaderDepth?: number;
  /** Header JSON values: default 256; hard ceiling 4096. */ readonly maxHeaderNodes?: number;
  /** Each decoded header string/key: default 4096 UTF-8 bytes; hard ceiling 16384. */ readonly maxStringBytes?: number;
  /** Conservative materialization policy units, not measured heap: default 96 MiB; hard ceiling 384 MiB. */ readonly maxMemoryBytes?:
    number;
  /** One returned interval: default 1 MiB; hard ceiling 32 MiB. */ readonly maxReadBytes?: number;
}

/** Authentication and retained plaintext are separate from returned range bytes. */
export interface JweWorkType extends FormatWorkType {
  /** Ciphertext bytes that were authenticated. */
  readonly authenticatedBytes: number;
  /** Plaintext bytes that the reader keeps after decryption. */
  readonly retainedPlaintextBytes: number;
  /** Calls to the Web Crypto implementation. */
  readonly nativeCalls: number;
  /** Bytes that the reader allocated. */
  readonly materializedBytes: number;
}

/** Plaintext bytes and the work it took to decrypt them. */
export interface JweReadType {
  /** The plaintext bytes. The caller owns them. */
  readonly bytes: Uint8Array;
  /** The whole JWE message was authenticated before any plaintext was returned. */
  readonly integrity: "whole-jwe-message-authenticated";
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** Exact original encoded header is AAD; its serialization is never reconstructed. */
export interface JweHeaderType {
  /** The protected header, Base64url encoded as in the file. It is the additional authenticated data. */
  readonly encoded: string;
  /** The protected header as decoded JSON text. */
  readonly raw: string;
  /** The parsed protected header. */
  readonly protected: Readonly<JweProtectedType>;
}

/** Borrow this source only while its opening owner is alive. Returned copies remain caller-owned. */
export interface JweSource extends ByteSource {
  /**
   * Reads bytes from the compact JWE text.
   * @param offset Byte offset in the JWE.
   * @param length Number of bytes to read.
   * @param options Limits and cancellation.
   */
  read(offset: number, length: number, options?: JweReadOptionsType): Promise<Uint8Array>;
}

/** Disposal rejects new/reentrant unfinished reads and clears the private snapshot best-effort. */
export interface JweOpened extends Disposable {
  /** The JWE profile of the message. */
  readonly profile: JweProfileType;
  /** The parsed header. */
  readonly header: JweHeaderType;
  /** The whole JWE message was authenticated. */
  readonly integrity: "whole-jwe-message-authenticated";
  /** The byte source of the message. */
  readonly source: JweSource;
  /** Work charged so far by this handle. */
  readonly work: JweWorkType;
  /**
   * Returns a range of the decrypted and authenticated plaintext.
   * @param offset Byte offset in the plaintext.
   * @param length Number of plaintext bytes.
   * @param options Limits and cancellation.
   */
  read(offset: number, length: number, options?: JweReadOptionsType): Promise<JweReadType>;
  /** Clears the decrypted plaintext and keys as far as JavaScript allows. */
  dispose(): void;
}
