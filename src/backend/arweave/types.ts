/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type {
  ArweaveData,
  ArweaveDataOptionsType,
  ArweaveLimitsType,
  ArweaveTransaction,
  ArweaveVerifyOptionsType,
} from "../../content/arweave/mod.ts";

/** Constructor limits remain authoritative across all transactions created by this client. No globals are acquired. */
export interface ArweaveClientOptionsType extends Omit<ArweaveVerifyOptionsType, "expectedId" | "expectedOwner"> {
  /** An HTTP(S) origin with no user information, path prefix, query or fragment. */ readonly url: string | URL;
  /** Fetch implementation that the client borrows for every request. */
  readonly fetch: typeof fetch;
}

/** Open limits are inherited by its later data read. An expected owner is a computed address, not a trust anchor. */
export interface ArweaveOpenOptionsType extends ArweaveLimitsType {
  /** Owner address that the transaction must have. A different owner fails the open. */
  readonly expectedOwner?: string;
  /** Largest transaction header to read, in bytes. */
  readonly maxHeaderBytes?: number;
}

/** Header authenticity is separate from downloaded payload verification and chain inclusion. */
export interface ArweaveRemoteTransaction {
  /** The verified transaction header. */
  readonly transaction: Omit<ArweaveTransaction, "verifyData">;
  /** Downloads all signed bytes once per call and returns only a completely verified owned snapshot. Empty signed data needs no download. */
  read(options: ArweaveDataOptionsType): Promise<ArweaveData>;
}

/** Read-only native gateway surface. No status, proof-range, upload, funding, wallet or ambient authentication route. */
export interface ArweaveClient {
  /**
   * Fetches the transaction `id` and checks its header, without downloading its data.
   * @param id Base64url transaction ID.
   * @param options Limits and cancellation for the request.
   */
  open(id: string, options?: ArweaveOpenOptionsType): Promise<ArweaveRemoteTransaction>;
}
