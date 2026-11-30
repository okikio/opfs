/**
 * Schemas and limits for Glacier credentials, jobs, vaults, uploads and parts.
 *
 * @module
 */
import { z } from "zod";

/** Native tree leaf and minimum multipart part size. */
export const GLACIER_MIB = 1024 * 1024;

/** Provider bounds; these do not authorize materializing a 4 GiB part. */
export const GLACIER_LIMITS: Readonly<{
  maxParts: number;
  minPartBytes: number;
  maxPartBytes: number;
  maxPage: number;
  maxJobPage: number;
}> = Object.freeze({
  maxParts: 10000,
  minPartBytes: GLACIER_MIB,
  maxPartBytes: 4 * 1024 ** 3,
  maxPage: 1000,
  maxJobPage: 50,
});

/** Static credentials are caller-owned; the client performs no environment discovery. */
export const GlacierCredentialsSchema: z.ZodObject<{
  accessKeyId: z.ZodString;
  secretAccessKey: z.ZodString;
  sessionToken: z.ZodOptional<z.ZodString>;
}, z.core.$strict> = z.object({
  accessKeyId: z.string().min(1),
  secretAccessKey: z.string().min(1),
  sessionToken: z.string().min(1).optional(),
}).strict();

/** Access key, secret and optional session token for SigV4 signing. */
export type GlacierCredentialsType = z.infer<typeof GlacierCredentialsSchema>;

/** A SHA-256 tree hash as 64 hexadecimal digits. Parsing makes the digits lower case. */
export const GlacierHashSchema: z.ZodPipe<z.ZodString, z.ZodTransform<string, string>> = z.string().length(64).refine(
  (value) => !/[^0-9a-fA-F]/.test(value),
  "Expected a 32-byte hexadecimal digest.",
).transform((value) => value.toLowerCase());

/** A size in bytes: a safe non-negative integer. */
export const GlacierSizeSchema: z.ZodNumber = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

/** Scan without allocating a token-sized character array; malformed Unicode cannot round-trip through URI encoding. */
export function tokenText(value: string, minimum: number): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < minimum || code === 127) return false;
  }
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(value);
}

/** A vault, archive, job or upload ID: well-formed Unicode with no whitespace, control characters or dot segments. */
export const GlacierIdSchema: z.ZodString = z.string().min(1).refine(
  (value) => value !== "." && value !== ".." && tokenText(value, 33),
  "An identity must be well-formed Unicode, without dot segments, whitespace, or control characters.",
);

/** Pagination tokens are opaque query data; spaces are encoded, not interpreted as path separators. */
export const GlacierMarkerSchema: z.ZodString = z.string().min(1).refine(
  (value) => tokenText(value, 32),
  "A marker must be well-formed Unicode without control characters.",
);

/** Native jobs preserve action-dependent nulls rather than inventing archive metadata for inventories. */
export const GlacierJobSchema: z.ZodObject<{
  JobId: typeof GlacierIdSchema;
  Action: z.ZodEnum<
    { ArchiveRetrieval: "ArchiveRetrieval"; InventoryRetrieval: "InventoryRetrieval"; Select: "Select" }
  >;
  Completed: z.ZodBoolean;
  StatusCode: z.ZodEnum<{ InProgress: "InProgress"; Succeeded: "Succeeded"; Failed: "Failed" }>;
  ArchiveId: z.ZodOptional<z.ZodNullable<typeof GlacierIdSchema>>;
  ArchiveSizeInBytes: z.ZodOptional<z.ZodNullable<typeof GlacierSizeSchema>>;
  ArchiveSHA256TreeHash: z.ZodOptional<z.ZodNullable<typeof GlacierHashSchema>>;
  InventorySizeInBytes: z.ZodOptional<z.ZodNullable<typeof GlacierSizeSchema>>;
  RetrievalByteRange: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  SHA256TreeHash: z.ZodOptional<z.ZodNullable<typeof GlacierHashSchema>>;
  CreationDate: z.ZodOptional<z.ZodString>;
  CompletionDate: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  StatusMessage: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  NextInventoryRetrievalMarker: z.ZodOptional<z.ZodNullable<typeof GlacierMarkerSchema>>;
}, z.core.$loose> = z.object({
  JobId: GlacierIdSchema,
  Action: z.enum(["ArchiveRetrieval", "InventoryRetrieval", "Select"]),
  Completed: z.boolean(),
  StatusCode: z.enum(["InProgress", "Succeeded", "Failed"]),
  ArchiveId: GlacierIdSchema.nullable().optional(),
  ArchiveSizeInBytes: GlacierSizeSchema.nullable().optional(),
  ArchiveSHA256TreeHash: GlacierHashSchema.nullable().optional(),
  InventorySizeInBytes: GlacierSizeSchema.nullable().optional(),
  RetrievalByteRange: z.string().nullable().optional(),
  SHA256TreeHash: GlacierHashSchema.nullable().optional(),
  CreationDate: z.string().optional(),
  CompletionDate: z.string().nullable().optional(),
  StatusMessage: z.string().nullable().optional(),
  NextInventoryRetrievalMarker: GlacierMarkerSchema.nullable().optional(),
}).passthrough();

/** Validated native description, including nullable provider observations. */
export type GlacierJobType = z.infer<typeof GlacierJobSchema>;

/** Native vault observations describe a historical inventory, not a live object listing. */
export const GlacierVaultSchema: z.ZodObject<{
  VaultARN: z.ZodString;
  VaultName: z.ZodString;
  CreationDate: z.ZodString;
  LastInventoryDate: z.ZodOptional<z.ZodNullable<z.ZodString>>;
  NumberOfArchives: typeof GlacierSizeSchema;
  SizeInBytes: typeof GlacierSizeSchema;
}, z.core.$loose> = z.object({
  VaultARN: z.string().min(1),
  VaultName: z.string().min(1),
  CreationDate: z.string().min(1),
  LastInventoryDate: z.string().nullable().optional(),
  NumberOfArchives: GlacierSizeSchema,
  SizeInBytes: GlacierSizeSchema,
}).passthrough();

/** Historical vault inventory facts reported by the provider. */
export type GlacierVaultType = z.infer<typeof GlacierVaultSchema>;

/** Multipart upload scope is admitted again on every operation; no hidden live upload state is retained. */
export const GlacierUploadSchema: z.ZodObject<{
  id: typeof GlacierIdSchema;
  partSize: typeof GlacierSizeSchema;
  location: z.ZodOptional<z.ZodString>;
  requestId: z.ZodOptional<z.ZodString>;
}, z.core.$strict> = z.object({
  id: GlacierIdSchema,
  partSize: GlacierSizeSchema.positive(),
  /** Initiation receipt metadata remains admissible when passing the returned upload to later operations. */
  location: z.string().min(1).optional(),
  requestId: z.string().min(1).optional(),
}).strict();

/** Caller-persisted native upload identity and immutable layout. */
export type GlacierUploadType = z.infer<typeof GlacierUploadSchema>;

/** Each part identifies its inclusive original extent and tree hash, not a contiguous commit offset. */
export const GlacierPartSchema: z.ZodObject<{
  start: typeof GlacierSizeSchema;
  end: typeof GlacierSizeSchema;
  treeHash: typeof GlacierHashSchema;
}, z.core.$strict> = z.object({ start: GlacierSizeSchema, end: GlacierSizeSchema, treeHash: GlacierHashSchema })
  .strict();

/** A native part acknowledgement; its hash is not an independent download verification. */
export type GlacierPartType = z.infer<typeof GlacierPartSchema>;
