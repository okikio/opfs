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
  readonly signal?: AbortSignal;
}

/** Explicit native crypto capability and selected historical writer profile; no global crypto acquisition. */
export interface ArweaveVerifyOptionsType extends ArweaveLimitsType {
  readonly expectedId: string;
  readonly expectedOwner?: string;
  readonly profile: "rsa4096-pss32-v2";
  readonly subtle: Pick<SubtleCrypto, "digest" | "importKey" | "verify">;
  /** Raw JSON: default 1 MiB, hard 4 MiB. */ readonly maxHeaderBytes?: number;
  /** Tag pairs: default 256, hard 2048. */ readonly maxTags?: number;
  /** All decoded binary tag bytes: default 64 KiB, hard 256 KiB. */ readonly maxTagBytes?: number;
  /** Decimal quantity/reward digits: default 128, hard 512. */ readonly maxDecimalDigits?: number;
}

/** Complete root proof uses one explicit writer's chunk partition; other valid partitions may differ. */
export interface ArweaveDataOptionsType extends ArweaveLimitsType {
  readonly chunkProfile: "arweave-js-1.15.7";
  /** Whole payload: default 8 MiB, hard 16 MiB. */ readonly maxDataBytes?: number;
}

/** An encoded binary pair. Original order and bytes participate in the signature. */
export interface ArweaveTagType {
  readonly name: string;
  readonly value: string;
}

/** Counts reserved work, including failed attempts; materializedBytes is retained payload, not a heap estimate. */
export interface ArweaveWorkType extends FormatWorkType {
  readonly hashBytes: number;
  readonly digestCalls: number;
  readonly keyImports: number;
  readonly signatureVerifications: number;
  readonly materializedBytes: number;
  readonly chunks: number;
}

/** Owned immutable bytes matched an authenticated root in the selected writer profile. Chain state is unexamined. */
export interface ArweaveData {
  readonly id: string;
  readonly owner: string;
  readonly integrity: "rsa-signature-and-data-root";
  readonly chunkProfile: "arweave-js-1.15.7";
  readonly chain: "not-checked";
  readonly source: ByteSource;
  readonly work: ArweaveWorkType;
  /** Decode signed tags as strict UTF8 and bind this verified snapshot for ArFS inspection. No pin is followed. */
  metadata(): ArfsMetadataInputType;
}

/** Signature-valid header only. The embedded data field has not been authenticated. */
export interface ArweaveTransaction {
  readonly id: string;
  readonly owner: string;
  readonly dataSize: number;
  readonly dataRoot: string;
  readonly tags: readonly ArweaveTagType[];
  readonly profile: "rsa4096-pss32-v2";
  readonly integrity: "rsa-signature";
  readonly data: "not-checked";
  readonly chain: "not-checked";
  readonly work: ArweaveWorkType;
  /**
   * Checks the transaction's data against its `data_root`.
   * @param source Byte source over the data.
   * @param options Limits, cancellation and the hash function to use.
   */
  verifyData(source: ByteSource, options: ArweaveDataOptionsType): Promise<ArweaveData>;
}
