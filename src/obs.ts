/** Read one explicitly addressed object through the native Huawei Cloud OBS API. @module */
import { openSignedSource } from "./signed-source.ts";
import type { SignedSourceOptionsType } from "./signed-source.ts";
import type { ByteSourceType } from "./source.ts";

export type { FetchType } from "./request.ts";
export type { ByteSourceType, SourceReadOptionsType } from "./source.ts";
export type {
  SignedReadRequestType as ObsReadRequestType,
  SignedSourceOptionsType as ObsSourceOptionsType,
} from "./signed-source.ts";

/**
 * Open a native virtual-hosted OBS object over HTTPS.
 *
 * The caller supplies the exact object URL, optionally with a native versionId selector.
 * HEAD obtains its extent and strong ETag. Each later GET carries If-Match and an exact
 * range. The signer runs after those fields are set. No redirects or automatic retries
 * occur in this profile. Symbolic links are refused because their targets can change.
 */
export function openObsSource(input: string | URL, options: SignedSourceOptionsType): Promise<ByteSourceType> {
  return openSignedSource(input, options, {
    name: "OBS",
    auth: ["authorization", "date", "x-obs-date", "x-obs-security-token"],
    check(headers, version) {
      if (headers.get("x-obs-object-type") === "Symlink") {
        return "OBS symbolic links cannot confirm the target revision.";
      }

      if (version !== undefined && headers.get("x-obs-version-id") !== version) {
        return "OBS response did not confirm the requested object version.";
      }
    },
  });
}
