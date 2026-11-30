/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** A Drive resource is addressed by ID. Names are neither unique nor paths. */
export interface DriveFileType {
  /** Drive file ID. */
  readonly id: string;
  /** File name. */
  readonly name: string;
  /** MIME type. Folders have `application/vnd.google-apps.folder`. */
  readonly mimeType: string;
  /** Size in bytes, when Drive reports it. Google Docs files have no size. */
  readonly size?: number;
  /** IDs of the parent folders. */
  readonly parents?: readonly string[];
  /** True when the file is in the trash. */
  readonly trashed?: boolean;
  /** Opaque informational version; not a read precondition or immutable identity. */
  readonly version?: string;
}

/** The caller owns OAuth acquisition, scopes, refresh and account selection. */
export interface DriveOptionsType {
  /** Returns the bearer token for one request URL. The client calls it for each request, so a token can rotate. */
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Base URL of the service. */
  readonly endpoint?: string | URL;
  /** Base URL of the Drive upload API. Default: `https://www.googleapis.com/upload/drive/v3/`. */
  readonly uploadEndpoint?: string | URL;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly request?: RequestPolicyType;
  /** Largest number of pages that one list reads. */
  readonly maxPages?: number;
  /** Largest number of entries that one list returns. */
  readonly maxEntries?: number;
}

/** Explicit list corpus. Omit sharedDriveId for the authenticated user's corpus. */
export interface DriveListOptionsType {
  /** ID of the shared drive to list. Absent lists My Drive. */
  readonly sharedDriveId?: string;
  /** ID of the folder whose children to list. */
  readonly parent?: string;
  /** Token of the page to read, from an earlier page. */
  readonly pageToken?: string;
  /** Largest number of files on one page. */
  readonly pageSize?: number;
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Native page evidence remains visible, including incomplete search. */
export interface DrivePageType {
  /** Files of this page. */
  readonly files: readonly DriveFileType[];
  /** Token of the next page. Absent when this page is the last one. */
  readonly nextPageToken?: string;
  /** True when Drive did not search every location. The list can then be incomplete. */
  readonly incompleteSearch: boolean;
}

/** Protect resumable URLs as credentials; caller retains the fixed source and session exclusively. */
export interface DriveUploadType {
  /** URL of the resumable upload session. */
  readonly url: string;
  /** Total size of the upload in bytes. */
  readonly size: number;
  /** ID of the file that the upload replaces, when it updates a file. */
  readonly fileId?: string;
}

/** Only a validated final file receipt represents completed publication. */
export type DriveUploadStatusType =
  | Readonly<{ complete: false; offset: number }>
  | Readonly<{ complete: true; offset: number; file: DriveFileType }>;
