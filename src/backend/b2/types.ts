/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { B2AuthorizationSchema, B2FileSchema } from "./client.ts";
import type { FetchType } from "../../client/request.ts";
import type { ObjectBackend, ObjectGetOptionsType } from "../../driver/object.ts";

/**
 * The file record the Backblaze B2 native API returns after an upload: the file ID and name, bucket, length,
 * SHA-1, content type, upload time and custom file info. The file ID names this exact version.
 */
export type B2FileType = z.infer<typeof B2FileSchema>;

/** Secrets must be stored and rotated by the caller. */
export type B2AuthorizationType = z.infer<typeof B2AuthorizationSchema>;

/** Explicit client inputs. Fetch and SHA1 capability are borrowed; construction does not connect. */
export interface B2ClientOptionsType {
  /** Account authorization from `b2_authorize_account`. The caller refreshes it before it expires. */
  readonly authorization: B2AuthorizationType;
  /** ID of the bucket that the client reads and writes. */
  readonly bucketId: string;
  /** Fetch implementation that the client borrows for every request. */
  readonly fetch: FetchType;
  /** Web Crypto implementation for the cryptographic operations. */
  readonly subtle: SubtleCrypto;
  /** Largest body that one upload can send, in bytes. Default and maximum: the B2 single-upload limit. */
  readonly maxUploadBytes?: number;
}

/** Native operations remain available independently of the object/filesystem projection. */
export interface B2Client extends ObjectBackend {
  /** Largest body that one upload can send, in bytes, after the client resolved the option. */
  readonly maxUploadBytes: number;
  /**
   * Reads the metadata of one file version.
   * @param fileId B2 file ID of that version.
   * @param options Cancellation for the request.
   */
  getFileInfo(fileId: string, options?: { readonly signal?: AbortSignal }): Promise<B2FileType>;
  /**
   * Downloads one file version as a stream.
   * @param file The file version to download.
   * @param options Range and cancellation for the download.
   */
  download(file: B2FileType, options?: ObjectGetOptionsType): Promise<ReadableStream<Uint8Array>>;
  /**
   * Deletes one file version. Other versions of the same name stay.
   * @param file The file version to delete.
   * @param options Cancellation for the request.
   */
  deleteVersion(file: B2FileType, options?: { readonly signal?: AbortSignal }): Promise<void>;
}
