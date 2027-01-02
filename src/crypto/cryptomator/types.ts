/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource, SourceReadOptionsType } from "../../source.ts";

/** Explicit key context and finite aggregate work policy. Native cryptography is a trusted capability. */
export interface CryptomatorOptionsType extends FormatLimitsType, SourceReadOptionsType {
  /** Web Crypto implementation for the cryptographic operations. */
  readonly subtle: SubtleCrypto;
  /** Maximum compact configuration bytes. Default: 16 KiB; hard ceiling: 64 KiB. */
  readonly maxConfigurationBytes?: number;
  /** Maximum ciphertext filename bytes, including suffix. Default: 4096; hard ceiling: 16384. */
  readonly maxNameBytes?: number;
  /** Maximum complete covering chunks per read/verification. Default: 256; hard ceiling: 4096. */
  readonly maxChunks?: number;
  /** Aggregate admitted native calls, including imports, verification and generation; unused credits are not refunded. Default: 8192; ceiling: 1,000,000. */
  readonly maxNativeCalls?: number;
  /** Concurrent admitted operations; excess operations refuse without queueing. Default: 4; ceiling: 16. */
  readonly maxConcurrent?: number;
  /** Maximum live plaintext-source key slots. Default: 64; hard ceiling: 1024. Dispose sources to release slots. */
  readonly maxOpenFiles?: number;
}

/** Additional authority can narrow a read; it cannot remove the opening limits, ledger or signal. */
export interface CryptomatorReadOptionsType extends FormatLimitsType, SourceReadOptionsType {}

/** A stable encrypted source remains borrowed. The caller can explicitly assert otherwise unverified stability. */
export interface CryptomatorOpenOptionsType extends CryptomatorReadOptionsType {
  /** Allow a source that cannot prove that its bytes stay the same between reads. Default `false`. */
  readonly allowUnverifiedSource?: boolean;
}

/** Authentication applies only to the complete chunks covering this returned range. */
export interface CryptomatorReadType {
  /** The bytes that were read. The caller owns them. */
  readonly bytes: Uint8Array;
  /** Each chunk that the range touches was authenticated. */
  readonly scope: "covering-chunks-authenticated";
  /** Index of the first chunk that was read. */
  readonly firstChunk: number;
  /** Number of chunks that were read. */
  readonly chunks: number;
  /** Work charged by this read. */
  readonly work: FormatWorkType;
}

/** A plaintext source whose exact reads authenticate all complete covering chunks before returning. */
export interface CryptomatorSource extends ByteSource, AsyncDisposable {
  /** Cryptomator profile that the reader supports. */
  readonly profile: "cryptomator-format8-siv-gcm";
  /** The file header was authenticated. */
  readonly header: "authenticated";
  /** The plaintext length comes from the file size. It is not authenticated. */
  readonly originalLength: "not-authenticated";
  /**
   * Decrypts and authenticates a plaintext range.
   * @param offset Byte offset in the plaintext.
   * @param length Number of plaintext bytes.
   * @param options Limits and cancellation.
   */
  readVerified(offset: number, length: number, options?: CryptomatorReadOptionsType): Promise<CryptomatorReadType>;
  /** Checks all present chunks, not original EOF or freshness. No complete plaintext file is retained. */
  verify(options: CryptomatorReadOptionsType & { readonly maxCiphertextBytes: number }): Promise<{
    readonly scope: "all-present-chunks-authenticated";
    readonly chunks: number;
    readonly work: FormatWorkType;
  }>;
}

/** Trusted randomness, cancellation and byte limits for producing a new content file. */
export interface CryptomatorWriteOptionsType extends CryptomatorReadOptionsType {
  /** Secure Web Crypto random source. Supply the host Crypto object. */
  readonly random: Pick<Crypto, "getRandomValues">;
}

/** A key-owning capability for one verified configuration; sources and cancellation signals remain borrowed. */
export interface CryptomatorVault extends AsyncDisposable {
  /** Vault format. */
  readonly format: 8;
  /** Cipher combination of the vault. */
  readonly cipherCombo: "SIV_GCM";
  /** Length of an encrypted name, in characters, above which the vault shortens it. */
  readonly shorteningThreshold: number;
  /** Ordinary .c9r names only. The name is associated with its directory ID, not file contents. */
  decryptName(name: string, parentDirectoryId: string, options?: CryptomatorReadOptionsType): Promise<{
    readonly name: string;
    readonly scope: "name-and-parent-authenticated";
    readonly work: FormatWorkType;
  }>;
  /**
   * Opens one encrypted file of the vault and reads its header.
   * @param source Byte source over the encrypted file.
   * @param options Limits and cancellation.
   */
  open(source: ByteSource, options?: CryptomatorOpenOptionsType): Promise<CryptomatorSource>;
  /** Produce one complete encrypted content file. Keep input bytes stable until the call settles. */
  encrypt(bytes: Uint8Array, options: CryptomatorWriteOptionsType): Promise<Uint8Array<ArrayBuffer>>;
}
