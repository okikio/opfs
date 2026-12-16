/** Read one explicitly addressed object through the native Volcengine TOS API. @module */
import { openSignedSource } from "./signed-source.ts";
import type { SignedSourceOptionsType } from "./signed-source.ts";
import type { ByteSourceType } from "./source.ts";

export type { FetchType } from "./request.ts";
export type { ByteSourceType, SourceReadOptionsType } from "./source.ts";
export type {
  SignedReadRequestType as TosReadRequestType,
  SignedSourceOptionsType as TosSourceOptionsType,
} from "./signed-source.ts";

/**
 * Open a native virtual-hosted TOS object over HTTPS.
 *
 * The caller supplies the exact object URL, optionally with a native versionId selector.
 * HEAD obtains its extent and strong ETag. Each later GET carries If-Match and an exact
 * range. The signer runs after those fields are set. No redirects or automatic retries
 * occur in this profile.
 */
export function openTosSource(input: string | URL, options: SignedSourceOptionsType): Promise<ByteSourceType> {
  return openSignedSource(input, options, {
    name: "TOS",
    auth: ["authorization", "x-tos-date", "x-tos-security-token", "x-tos-content-sha256"],
    check(headers, version) {
      if (version !== undefined && headers.get("x-tos-version-id") !== version) {
        return "TOS response did not confirm the requested object version.";
      }
    },
  });
}
