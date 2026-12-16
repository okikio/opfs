/** Read one explicitly addressed object through the native QingStor API. @module */
import { openSignedSource } from "./signed-source.ts";
import type { SignedSourceOptionsType } from "./signed-source.ts";
import type { ByteSourceType } from "./source.ts";

export type { FetchType } from "./request.ts";
export type { ByteSourceType, SourceReadOptionsType } from "./source.ts";
export type {
  SignedReadRequestType as QingStorReadRequestType,
  SignedSourceOptionsType as QingStorSourceOptionsType,
} from "./signed-source.ts";

/**
 * Open a native QingStor object over HTTPS.
 *
 * Pass the exact object URL and an optional `version_id`. The application signs each
 * finalized request with native QingStor credentials. A conditional GET must match the
 * HEAD validator and exact byte extent. For an explicitly selected version, GET must
 * also confirm the version before the source returns bytes.
 */
export function openQingStorSource(input: string | URL, options: SignedSourceOptionsType): Promise<ByteSourceType> {
  return openSignedSource(input, options, {
    name: "QingStor",
    versionParam: "version_id",
    auth: ["authorization", "date", "x-qs-date"],
    check(headers, version, method) {
      if (headers.get("x-qs-delete-marker") === "true") {
        return "QingStor returned a deletion marker.";
      }
      const received = headers.get("x-qs-version-id");
      // QingStor documents the response version for GET. Some HEAD responses omit it.
      if (version !== undefined && (method === "GET" || received !== null) && received !== version) {
        return "QingStor response did not confirm the requested object version.";
      }
    },
  });
}
