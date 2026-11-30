/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { ByteSource, SourceReadOptionsType } from "../../source.ts";

/** Raw high-entropy HKDF input, or a borrowed HKDF key with caller-declared input length. */
export type TinkKeyType = Uint8Array | { readonly key: CryptoKey; readonly size: number };

/** Explicit cryptographic capabilities and bounded profile selection. No global state is acquired on import. */
export interface TinkOptionsType {
  /** Web Crypto implementation for the cryptographic operations. */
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
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Each segment of the range was authenticated. */
  readonly scope: "authenticated-segments";
  /** Index of the first segment that was read. */
  readonly firstSegment: number;
  /** Number of segments that were read. */
  readonly segmentCount: number;
  /** Ciphertext bytes that were read. */
  readonly ciphertextBytes: number;
}

/** Opened plaintext source; each read authenticates every complete covering segment before returning. */
export interface TinkSource extends ByteSource {
  /** Tink key profile that the reader supports. */
  readonly profile: "tink-aes-gcm-hkdf-sha256";
  /** Always `true`: opening authenticated the final segment. */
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
  /** Ciphertext segment size, in bytes. */
  readonly segmentBytes: number;
  /** Size of the derived AES key, in bytes. */
  readonly derivedKeyBytes: 16 | 32;
  /** Largest plaintext of one read, in bytes. */
  readonly maxReadBytes: number;
  /** Largest number of segments of one read. */
  readonly maxSegmentsPerRead: number;
  /** Largest associated data, in bytes. */
  readonly maxAssociatedDataBytes: number;
  /** Largest key, in bytes. */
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
