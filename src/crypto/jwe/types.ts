/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { JweProfileSchema, JweProtectedSchema } from "./mod.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/** The JWE algorithms and limits that a reader accepts. */
export type JweProfileType = z.infer<typeof JweProfileSchema>;

/** The checked JWE protected header. */
export type JweProtectedType = z.infer<typeof JweProtectedSchema>;

/** Only high-entropy direct AES keys; no password derivation or key resolution occurs. */
export type JweKeyType = Uint8Array | CryptoKey;

/** Limits and cancellation for reading plaintext from a JWE. */
export interface JweReadOptionsType extends FormatLimitsType {
  readonly signal?: AbortSignal;
}

/** Cryptography and input remain borrowed; opening owns one bounded plaintext snapshot. */
export interface JweOpenOptionsType extends JweReadOptionsType {
  readonly profile: JweProfileType;
  readonly key: JweKeyType;
  readonly subtle: SubtleCrypto;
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
  readonly authenticatedBytes: number;
  readonly retainedPlaintextBytes: number;
  readonly nativeCalls: number;
  readonly materializedBytes: number;
}

/** Plaintext bytes and the work it took to decrypt them. */
export interface JweReadType {
  readonly bytes: Uint8Array;
  readonly integrity: "whole-jwe-message-authenticated";
  readonly work: FormatWorkType;
}

/** Exact original encoded header is AAD; its serialization is never reconstructed. */
export interface JweHeaderType {
  readonly encoded: string;
  readonly raw: string;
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
  readonly profile: JweProfileType;
  readonly header: JweHeaderType;
  readonly integrity: "whole-jwe-message-authenticated";
  readonly source: JweSource;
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
