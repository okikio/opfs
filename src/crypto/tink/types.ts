/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource, SourceReadOptionsType } from "../../source.ts";

/** Raw high-entropy HKDF input, or a borrowed HKDF key with caller-declared input length. */
export type TinkKeyType = Uint8Array | { readonly key: CryptoKey; readonly size: number };

/** Explicit cryptographic capabilities and bounded profile selection. No global state is acquired on import. */
export interface TinkOptionsType {
  readonly subtle: SubtleCrypto;
  /** Must fill every byte using a cryptographically secure RNG. Deterministic fills belong only in tests. */
  readonly randomFill: (bytes: Uint8Array<ArrayBuffer>) => void;
  /** Tink ciphertext segment size, including the first header. Defaults to 1 MiB; implementation ceiling is 16 MiB. */
  readonly segmentBytes?: number;
  /** AES key length derived through HKDF-SHA256. Defaults to 32 bytes. */
  readonly derivedKeyBytes?: 16 | 32;
  /** Maximum plaintext allocation for one selected range. Defaults to 8 MiB. */
  readonly maxReadBytes?: number;
  /** Maximum covering segments in one selected read. Defaults to 64. */
  readonly maxSegmentsPerRead?: number;
  /** Maximum associated-data copy. Defaults to 64 KiB; the wire profile itself does not impose this policy. */
  readonly maxAssociatedDataBytes?: number;
  /** Maximum raw or declared HKDF input length. Defaults to 64 KiB. */
  readonly maxKeyBytes?: number;
}

/** Source consistency and cancellation policy for opening or encrypting one envelope. */
export interface TinkOpenOptionsType extends SourceReadOptionsType {
  /** Allows an otherwise undeclared source only under an explicit caller stability assertion. */
  readonly assumeStable?: boolean;
  /** Optional application-owned identity binding ciphertext snapshot, key context, AAD and profile for replay. */
  readonly identity?: string;
}

/** Evidence for one selected read, not a claim about unchecked segments. */
export interface TinkReadType {
  readonly bytes: Uint8Array;
  readonly scope: "authenticated-segments";
  readonly firstSegment: number;
  readonly segmentCount: number;
  readonly ciphertextBytes: number;
}

/** Opened plaintext source; each read authenticates every complete covering segment before returning. */
export interface TinkSource extends ByteSource {
  readonly profile: "tink-aes-gcm-hkdf-sha256";
  readonly finalSegmentVerified: true;
  /**
   * Decrypts and authenticates a plaintext range.
   * @param offset Byte offset in the plaintext.
   * @param length Number of plaintext bytes.
   * @param options Limits and cancellation.
   */
  readVerified(offset: number, length: number, options?: SourceReadOptionsType): Promise<TinkReadType>;
  /** Reads all encrypted segments under an explicit whole-ciphertext admission budget. */
  verify(options: SourceReadOptionsType & { readonly maxCiphertextBytes: number }): Promise<{
    readonly scope: "whole-envelope";
    readonly segments: number;
    readonly ciphertextBytes: number;
  }>;
}

/** A fixed SHA256, RAW-ciphertext profile. Tink keyset serialization and output prefixes are separate contracts. */
export interface TinkProfile {
  readonly segmentBytes: number;
  readonly derivedKeyBytes: 16 | 32;
  readonly maxReadBytes: number;
  readonly maxSegmentsPerRead: number;
  readonly maxAssociatedDataBytes: number;
  readonly maxKeyBytes: number;
  /**
   * Returns the ciphertext size for a plaintext of `plaintextSize` bytes.
   * @param plaintextSize Plaintext size in bytes.
   */
  ciphertextSize(plaintextSize: number): number;
  /** Encrypts a plaintext source into a ciphertext stream. */
  encrypt(
    source: ByteSource,
    key: TinkKeyType,
    associatedData?: Uint8Array,
    options?: TinkOpenOptionsType,
  ): ReadableStream<Uint8Array>;
  /** Opens a ciphertext source and checks its header, without decrypting the segments. */
  open(
    source: ByteSource,
    key: TinkKeyType,
    associatedData?: Uint8Array,
    options?: TinkOpenOptionsType,
  ): Promise<TinkSource>;
}
