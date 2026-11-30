/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { FetchType, RequestPolicyType } from "../../client/request.ts";

/** Descriptor declarations are not evidence that the referenced content exists or has been fetched. */
export interface OciDescriptorType {
  readonly mediaType: string;
  readonly digest: string;
  readonly size: number;
  readonly artifactType?: string;
  readonly annotations?: Readonly<Record<string, string>>;
}

/** Verified exact response bytes and a supported manifest shape, without layer traversal or signature trust. */
export interface OciManifestType {
  readonly digest: string;
  readonly integrity: "sha256";
  readonly mediaType: string;
  readonly bytes: Uint8Array;
  readonly kind: "manifest" | "index";
  readonly config?: OciDescriptorType;
  readonly layers?: readonly OciDescriptorType[];
  readonly manifests?: readonly OciDescriptorType[];
  readonly subject?: OciDescriptorType;
  readonly artifactType?: string;
  readonly annotations?: Readonly<Record<string, string>>;
}

/** Registry-local credentials are acquired explicitly, never from challenges, files or ambient configuration. */
export interface OciOptionsType {
  /** Registry origin, optionally with a deployment prefix ending in '/'. */
  readonly registry: string | URL;
  readonly repository: string;
  readonly headers?: (url: URL, signal?: AbortSignal) => HeadersInit | Promise<HeadersInit>;
  readonly fetch?: FetchType;
  readonly request?: RequestPolicyType;
  /** Exact origins admitted for blob GET/HEAD redirects. Credentials are omitted even for same-origin redirects. */
  readonly redirectOrigins?: readonly string[];
  readonly maxRedirects?: number;
  /** Explicit trusted private-registry/test policy; HTTPS is otherwise mandatory. */
  readonly allowHttp?: boolean;
  readonly maxManifestBytes?: number;
  readonly maxBlobBytes?: number;
  readonly maxPages?: number;
  readonly maxTags?: number;
}

/** HEAD is server-asserted metadata, not proof of a blob's digest or immutable bytes. */
export interface OciBlobType {
  readonly digest: string;
  readonly size: number;
  readonly integrity: "server";
}

/** Tags are mutable pointers. Native continuation authority remains bound to this repository's tags route. */
export interface OciTagsType {
  readonly tags: readonly string[];
  readonly next?: string;
}
