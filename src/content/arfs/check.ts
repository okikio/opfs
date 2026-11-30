/** Metadata schemas and identifier, string and JSON checks for public ArFS. @module */
import { assertAtMost } from "../../format/budget.ts";
import { z } from "zod";
import { invalid, jsonError } from "../../format/error.ts";
import { parseJson, readSafeInteger } from "../../json.ts";

/** Schemas own serialized authority; unknown JSON remains available only as inert original text. */
export const EntitySchema: z.ZodObject<{ name: z.ZodString; isHidden: z.ZodOptional<z.ZodBoolean> }> = z.object({
  name: z.string(),
  isHidden: z.boolean().optional(),
});
/** The drive-specific fields of drive metadata. */
export const DriveSchema: z.ZodObject<{ rootFolderId: z.ZodString }> = z.object({ rootFolderId: z.string() });
/** The file-specific fields of file metadata. */
export const FileSchema: z.ZodObject<
  {
    size: z.ZodNumber;
    dataTxId: z.ZodString;
    dataContentType: z.ZodString;
    lastModifiedDate: z.ZodNumber;
    pinnedDataOwner: z.ZodOptional<z.ZodString>;
  }
> = z.object({
  size: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  dataTxId: z.string(),
  dataContentType: z.string(),
  lastModifiedDate: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  pinnedDataOwner: z.string().optional(),
});
/** Preflight UTF16 before UTF8 encoding so malicious caller strings cannot force unbounded temporary allocations. */
export function utf8(value: string, maximum: number, name: string): number {
  if (typeof value !== "string") throw new TypeError(`${name} must be a string.`);
  assertAtMost(value.length, maximum, name);
  if (!value.isWellFormed()) throw invalid(`${name} has unpaired UTF16 surrogates.`);
  const length = new TextEncoder().encode(value).byteLength;
  assertAtMost(length, maximum, name);
  return length;
}
/** Checks an entity ID: a UUID. */
export function uuid(value: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw invalid("ArFS requires a UUID, not a path or encrypted sentinel.");
  }
  return value.toLowerCase();
}
/** A canonical 32-byte base64url identifier remains an assertion without transaction verification. */
export function txid(value: string): string {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value)) {
    throw invalid("ArFS transaction/owner ID requires canonical 32-byte base64url.");
  }
  return value;
}
/**
 * Parses ArFS metadata JSON within the policy limits.
 *
 * A repeated key is refused before any value is kept, because `JSON.parse`
 * would keep only the last `size` and drop the first without a trace. In file
 * metadata, the root `size` and `lastModifiedDate` must be exact decimal
 * integers: `Number()` would round `9007199254740993` or `1.0` to a value that
 * looks like valid authority.
 */
export function parseMetadata(
  text: string,
  depth: number,
  tokens: number,
  stringBytes: number,
  fileAuthority: boolean,
): unknown {
  return parseJson(text, {
    label: "ArFS",
    maxDepth: depth,
    maxTokens: tokens,
    maxString: stringBytes * 6 + 2,
    maxBytes: stringBytes,
    maxScalar: Number.MAX_SAFE_INTEGER,
    wellFormed: true,
    reserved: (key) => key === "__proto__",
    number(raw, path) {
      const key = path.length === 1 ? path[0] : undefined;
      if (fileAuthority && (key === "size" || key === "lastModifiedDate")) {
        const value = readSafeInteger(raw);
        if (value === undefined || value < 0) {
          throw invalid(`ArFS ${key} requires an exact safe decimal integer token.`);
        }
        return value;
      }
      return Number(raw);
    },
    error: jsonError,
  });
}
