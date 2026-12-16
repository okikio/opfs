/** Read one explicitly addressed object through the native Alibaba Cloud OSS API. @module */
import { openSignedSource } from "./signed-source.ts";
import type { SignedSourceOptionsType } from "./signed-source.ts";
import type { ByteSourceType } from "./source.ts";

export type { FetchType } from "./request.ts";
export type { ByteSourceType, SourceReadOptionsType } from "./source.ts";
export type {
  SignedReadRequestType as OssReadRequestType,
  SignedSourceOptionsType as OssSourceOptionsType,
} from "./signed-source.ts";

/**
 * Open a native virtual-hosted OSS object over HTTPS.
 *
 * The caller supplies the exact object URL, optionally with a native versionId selector.
 * HEAD obtains its extent and strong ETag. Each later GET carries If-Match and an exact
 * range. The signer runs after those fields are set. No redirects or automatic retries
 * occur in this profile. Both responses must identify a regular object. Browser CORS must expose
 * the object type and version headers alongside the HTTP range headers.
 */
export function openOssSource(input: string | URL, options: SignedSourceOptionsType): Promise<ByteSourceType> {
  return openSignedSource(input, options, {
    name: "OSS",
    auth: ["authorization", "date", "x-oss-date", "x-oss-security-token", "x-oss-content-sha256"],
    check(headers, version) {
      const type = headers.get("x-oss-object-type");
      if (
        (type !== "Normal" && type !== "Appendable" && type !== "Multipart") ||
        headers.get("content-type") === "application/x-directory"
      ) return "OSS response did not identify a regular object.";

      // The provider's HEAD examples use versionId without the second hyphen.
      const confirmed = headers.get("x-oss-version-id");
      const alternate = headers.get("x-oss-versionid");
      if (
        version !== undefined && ((confirmed ?? alternate) !== version || (alternate !== null && alternate !== version))
      ) {
        return "OSS response did not confirm the requested object version.";
      }
    },
  });
}
