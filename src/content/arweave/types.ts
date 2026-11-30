/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import type { ArfsMetadataInputType } from "../arfs/mod.ts";

/** Local finite policies. Hash work and retained payload are distinct from returned range copies. */
export interface ArweaveLimitsType extends FormatLimitsType {
  /** Hash input bytes: default 64 MiB, hard 256 MiB, cumulative across this transaction. */ readonly maxHashBytes?:
    number;
  /** Digest calls: default 4096, hard 16384, cumulative across this transaction. */ readonly maxDigestCalls?: number;
  /** Retained verified payload: default 8 MiB, hard 16 MiB; metadata has its separate header cap. */ readonly maxMaterializedBytes?:
    number;
  /** Advanced composition: at most 16 distinct explicit owners across the inherited operation chain. */ readonly ledgers?:
    readonly FormatLedger[];
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Explicit native crypto capability and selected historical writer profile; no global crypto acquisition. */
export interface ArweaveVerifyOptionsType extends ArweaveLimitsType {
  /** Transaction ID that the transaction must have. */
  readonly expectedId: string;
  /** Owner address that the transaction must have. */
  readonly expectedOwner?: string;
  /** Signature profile that the reader supports. */
  readonly profile: "rsa4096-pss32-v2";
  /** Web Crypto `digest` implementation for content hashes. */
  readonly subtle: Pick<SubtleCrypto, "digest" | "importKey" | "verify">;
  /** Raw JSON: default 1 MiB, hard 4 MiB. */ readonly maxHeaderBytes?: number;
  /** Tag pairs: default 256, hard 2048. */ readonly maxTags?: number;
  /** All decoded binary tag bytes: default 64 KiB, hard 256 KiB. */ readonly maxTagBytes?: number;
  /** Decimal quantity/reward digits: default 128, hard 512. */ readonly maxDecimalDigits?: number;
}

/** Complete root proof uses one explicit writer's chunk partition; other valid partitions may differ. */
export interface ArweaveDataOptionsType extends ArweaveLimitsType {
  /** Chunking profile for the data root. */
  readonly chunkProfile: "arweave-js-1.15.7";
  /** Whole payload: default 8 MiB, hard 16 MiB. */ readonly maxDataBytes?: number;
}

/** An encoded binary pair. Original order and bytes participate in the signature. */
export interface ArweaveTagType {
  /** Tag name, decoded. */
  readonly name: string;
  /** Tag value, decoded. */
  readonly value: string;
}

/** Counts reserved work, including failed attempts; materializedBytes is retained payload, not a heap estimate. */
export interface ArweaveWorkType extends FormatWorkType {
  /** Bytes that were hashed. */
  readonly hashBytes: number;
  /** Calls to the digest implementation. */
  readonly digestCalls: number;
  /** Key imports. */
  readonly keyImports: number;
  /** Signature verifications. */
  readonly signatureVerifications: number;
  /** Bytes that the reader allocated. */
  readonly materializedBytes: number;
  /** Data chunks that were hashed. */
  readonly chunks: number;
}

/** Owned immutable bytes matched an authenticated root in the selected writer profile. Chain state is unexamined. */
export interface ArweaveData {
  /** Transaction ID. */
  readonly id: string;
  /** Owner address. */
  readonly owner: string;
  /** The signature and the data root were checked. */
  readonly integrity: "rsa-signature-and-data-root";
  /** Chunking profile for the data root. */
  readonly chunkProfile: "arweave-js-1.15.7";
  /** The reader did not check that the transaction is on the chain. */
  readonly chain: "not-checked";
  /** The verified data bytes. */
  readonly source: ByteSource;
  /** Work charged by the verification. */
  readonly work: ArweaveWorkType;
  /** Decode signed tags as strict UTF8 and bind this verified snapshot for ArFS inspection. No pin is followed. */
  metadata(): ArfsMetadataInputType;
}

/** Signature-valid header only. The embedded data field has not been authenticated. */
export interface ArweaveTransaction {
  /** Transaction ID. */
  readonly id: string;
  /** Owner address. */
  readonly owner: string;
  /** Size of the data in bytes. */
  readonly dataSize: number;
  /** Data root, Base64url encoded. */
  readonly dataRoot: string;
  /** Tags of the transaction. */
  readonly tags: readonly ArweaveTagType[];
  /** Signature profile. */
  readonly profile: "rsa4096-pss32-v2";
  /** The signature was checked. */
  readonly integrity: "rsa-signature";
  /** The data was not checked yet. */
  readonly data: "not-checked";
  /** The reader did not check that the transaction is on the chain. */
  readonly chain: "not-checked";
  /** Work charged by the verification. */
  readonly work: ArweaveWorkType;
  /**
   * Checks the transaction's data against its `data_root`.
   * @param source Byte source over the data.
   * @param options Limits, cancellation and the hash function to use.
   */
  verifyData(source: ByteSource, options: ArweaveDataOptionsType): Promise<ArweaveData>;
}
