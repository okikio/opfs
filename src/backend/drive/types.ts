/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** A Drive resource is addressed by ID. Names are neither unique nor paths. */
export interface DriveFileType {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly size?: number;
  readonly parents?: readonly string[];
  readonly trashed?: boolean;
  /** Opaque informational version; not a read precondition or immutable identity. */
  readonly version?: string;
}

/** The caller owns OAuth acquisition, scopes, refresh and account selection. */
export interface DriveOptionsType {
  readonly token: (url: URL, signal?: AbortSignal) => string | Promise<string>;
  readonly fetch?: FetchType;
  readonly endpoint?: string | URL;
  readonly uploadEndpoint?: string | URL;
  readonly request?: RequestPolicyType;
  readonly maxPages?: number;
  readonly maxEntries?: number;
}

/** Explicit list corpus. Omit sharedDriveId for the authenticated user's corpus. */
export interface DriveListOptionsType {
  readonly sharedDriveId?: string;
  readonly parent?: string;
  readonly pageToken?: string;
  readonly pageSize?: number;
  readonly signal?: AbortSignal;
}

/** Native page evidence remains visible, including incomplete search. */
export interface DrivePageType {
  readonly files: readonly DriveFileType[];
  readonly nextPageToken?: string;
  readonly incompleteSearch: boolean;
}

/** Protect resumable URLs as credentials; caller retains the fixed source and session exclusively. */
export interface DriveUploadType {
  readonly url: string;
  readonly size: number;
  readonly fileId?: string;
}

/** Only a validated final file receipt represents completed publication. */
export type DriveUploadStatusType =
  | Readonly<{ complete: false; offset: number }>
  | Readonly<{ complete: true; offset: number; file: DriveFileType }>;
