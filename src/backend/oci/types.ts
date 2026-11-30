/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Descriptor declarations are not evidence that the referenced content exists or has been fetched. */
export interface OciDescriptorType {
  /** Media type of the content. */
  readonly mediaType: string;
  /** Digest of the content, such as `sha256:…`. */
  readonly digest: string;
  /** Size of the content in bytes. */
  readonly size: number;
  /** Artifact type, when the descriptor gives one. */
  readonly artifactType?: string;
  /** Annotations of the descriptor. */
  readonly annotations?: Readonly<Record<string, string>>;
}

/** Verified exact response bytes and a supported manifest shape, without layer traversal or signature trust. */
export interface OciManifestType {
  /** Digest of the manifest bytes. */
  readonly digest: string;
  /** The client checked the bytes against a SHA-256 digest. */
  readonly integrity: "sha256";
  /** Media type of the manifest. */
  readonly mediaType: string;
  /** Manifest bytes, as the registry sent them. */
  readonly bytes: Uint8Array;
  /** `manifest` for an image manifest, `index` for an image index. */
  readonly kind: "manifest" | "index";
  /** Config descriptor, for an image manifest. */
  readonly config?: OciDescriptorType;
  /** Layer descriptors, for an image manifest. */
  readonly layers?: readonly OciDescriptorType[];
  /** Manifest descriptors, for an image index. */
  readonly manifests?: readonly OciDescriptorType[];
  /** Subject descriptor, when the manifest refers to another manifest. */
  readonly subject?: OciDescriptorType;
  /** Artifact type, when the manifest gives one. */
  readonly artifactType?: string;
  /** Annotations of the manifest. */
  readonly annotations?: Readonly<Record<string, string>>;
}

/** Registry-local credentials are acquired explicitly, never from challenges, files or ambient configuration. */
export interface OciOptionsType {
  /** Registry origin, optionally with a deployment prefix ending in '/'. */
  readonly registry: string | URL;
  /** Repository name, such as `library/alpine`. */
  readonly repository: string;
  /** Returns extra headers, such as `Authorization`, for one request URL. */
  readonly headers?: (url: URL, signal?: AbortSignal) => HeadersInit | Promise<HeadersInit>;
  /** Fetch implementation that the client borrows. Default: `globalThis.fetch`. */
  readonly fetch?: FetchType;
  /** Timeout and retry policy for each request. See `RequestPolicyType`. */
  readonly request?: RequestPolicyType;
  /** Exact origins admitted for blob GET/HEAD redirects. Credentials are omitted even for same-origin redirects. */
  readonly redirectOrigins?: readonly string[];
  /** Largest number of redirects to follow for one blob request. */
  readonly maxRedirects?: number;
  /** Explicit trusted private-registry/test policy; HTTPS is otherwise mandatory. */
  readonly allowHttp?: boolean;
  /** Largest manifest to read, in bytes. */
  readonly maxManifestBytes?: number;
  /** Largest blob to read, in bytes. */
  readonly maxBlobBytes?: number;
  /** Largest number of pages that one list reads. */
  readonly maxPages?: number;
  /** Largest number of tags that one list returns. */
  readonly maxTags?: number;
}

/** HEAD is server-asserted metadata, not proof of a blob's digest or immutable bytes. */
export interface OciBlobType {
  /** Digest of the blob. */
  readonly digest: string;
  /** Size of the blob in bytes. */
  readonly size: number;
  /** The registry gave the bytes. The client did not check them against the digest. */
  readonly integrity: "server";
}

/** Tags are mutable pointers. Native continuation authority remains bound to this repository's tags route. */
export interface OciTagsType {
  /** Tags of this page. */
  readonly tags: readonly string[];
  /** Value for the `last` query parameter of the next page. Absent when this page is the last one. */
  readonly next?: string;
}
