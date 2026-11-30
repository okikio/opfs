/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import { z } from "zod";
import { B2AuthorizationSchema, B2FileSchema } from "./client.ts";
import type { FetchType } from "../../client/request.ts";
import type { ObjectBackend, ObjectGetOptionsType } from "../../driver/object.ts";

/** Metadata received from the B2 native protocol. */
export type B2FileType = z.infer<typeof B2FileSchema>;

/** Secrets must be stored and rotated by the caller. */
export type B2AuthorizationType = z.infer<typeof B2AuthorizationSchema>;

/** Explicit client inputs. Fetch and SHA1 capability are borrowed; construction does not connect. */
export interface B2ClientOptionsType {
  readonly authorization: B2AuthorizationType;
  readonly bucketId: string;
  readonly fetch: FetchType;
  readonly subtle: SubtleCrypto;
  readonly maxUploadBytes?: number;
}

/** Native operations remain available independently of the object/filesystem projection. */
export interface B2Client extends ObjectBackend {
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
