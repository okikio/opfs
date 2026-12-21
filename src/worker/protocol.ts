/** Validates messages at the browser worker boundary. @module */
import { z } from "zod";
import { ErrorCodeSchema } from "../schema/mod.ts";

/** Per-message byte limit for the initial buffered worker API. */
export const maxBytes = 8 * 1024 * 1024;
/** Per-session admission bound, independent of idle lifetime. */
export const maxPending = 16;
const IdSchema = z.int().positive();
const PathSchema = z.string().max(4096);
const BytesSchema = z.instanceof(Uint8Array).refine((bytes) => bytes.byteLength <= maxBytes);
const StatSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("file"),
    path: PathSchema,
    name: z.string(),
    size: z.int().nonnegative(),
    lastModified: z.number(),
    mediaType: z.string(),
  }),
  z.strictObject({
    kind: z.literal("directory"),
    path: PathSchema,
    name: z.string(),
    lastModified: z.number().optional(),
  }),
]);

/** The worker accepts a fixed operation list. No message can change the mount. */
export const RequestSchema = z.discriminatedUnion("operation", [
  z.strictObject({ id: IdSchema, operation: z.literal("connect"), version: z.literal(1), mount: PathSchema }),
  z.strictObject({ id: IdSchema, operation: z.literal("read"), path: PathSchema }),
  z.strictObject({ id: IdSchema, operation: z.literal("stat"), path: PathSchema }),
  z.strictObject({
    id: IdSchema,
    operation: z.literal("write"),
    path: PathSchema,
    bytes: BytesSchema,
    parents: z.boolean(),
  }),
  z.strictObject({ id: IdSchema, operation: z.literal("close") }),
  z.strictObject({ operation: z.literal("ping") }),
]);

export type RequestType = z.output<typeof RequestSchema>;
export type OperationType = Exclude<RequestType, { operation: "ping" }>;

/** Stable filesystem error fields survive structured clone. The native cause stays in its own realm. */
export const ReplySchema = z.discriminatedUnion("ok", [
  z.strictObject({
    id: IdSchema,
    ok: z.literal(true),
    value: z.union([z.undefined(), BytesSchema, StatSchema, IdSchema]),
  }),
  z.strictObject({
    id: z.int().nonnegative(),
    ok: z.literal(false),
    error: z.strictObject({
      name: z.literal("FileSystemError"),
      code: ErrorCodeSchema,
      operation: z.string(),
      path: z.string().optional(),
      message: z.string(),
    }),
  }),
]);

export type ReplyType = z.output<typeof ReplySchema>;
export type ReplyValueType = Extract<ReplyType, { ok: true }>["value"];
