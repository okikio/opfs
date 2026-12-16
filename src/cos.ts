/** Read one explicitly addressed object through the native Tencent Cloud COS API. @module */
import { openSignedSource } from "./signed-source.ts";
import type { SignedSourceOptionsType } from "./signed-source.ts";
import type { ByteSourceType } from "./source.ts";

export type { FetchType } from "./request.ts";
export type { ByteSourceType, SourceReadOptionsType } from "./source.ts";
export type {
  SignedReadRequestType as CosReadRequestType,
  SignedSourceOptionsType as CosSourceOptionsType,
} from "./signed-source.ts";

/**
 * Open a native virtual-hosted COS object over HTTPS.
 *
 * The caller supplies the exact object URL, optionally with a native versionId selector.
 * HEAD obtains its extent and strong ETag. Each later GET carries If-Match and an exact
 * range. The signer runs after those fields are set. No redirects or automatic retries
 * occur in this profile. An object-wide CRC64 receipt does not verify a partial range.
 */
export function openCosSource(input: string | URL, options: SignedSourceOptionsType): Promise<ByteSourceType> {
  return openSignedSource(input, options, {
    name: "COS",
    auth: ["authorization", "date", "x-cos-security-token"],
    check(headers, version) {
      if (version !== undefined && headers.get("x-cos-version-id") !== version) {
        return "COS response did not confirm the requested object version.";
      }
    },
  });
}
