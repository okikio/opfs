/** Zod schemas for the serialized shape of an OCFL 1.1 inventory. @module */
import { z } from "zod";

// Schemas enforce only the serialized shape. `openOcfl` checks cross-record path and digest invariants after them.
/** The `user` object of an OCFL version: a name and an optional address. */
export const OcflUserSchema: z.ZodObject<{ name: z.ZodString; address: z.ZodOptional<z.ZodString> }> = z.strictObject({
  name: z.string(),
  address: z.string().optional(),
});
/** One entry of the OCFL inventory `versions` map: creation time, logical state, message and user. */
export const OcflVersionSchema: z.ZodObject<{
  created: z.ZodString;
  state: z.ZodRecord<z.ZodString, z.ZodArray<z.ZodString>>;
  message: z.ZodOptional<z.ZodString>;
  user: z.ZodOptional<typeof OcflUserSchema>;
}> = z.strictObject({
  created: z.string(),
  state: z.record(z.string(), z.array(z.string())),
  message: z.string().optional(),
  user: OcflUserSchema.optional(),
});
/** The serialized shape of an OCFL 1.1 `inventory.json`. The parser checks path and digest rules after this schema. */
export const OcflInventorySchema: z.ZodObject<{
  id: z.ZodString;
  type: z.ZodLiteral<"https://ocfl.io/1.1/spec/#inventory">;
  digestAlgorithm: z.ZodEnum<{ sha256: "sha256"; sha512: "sha512" }>;
  head: z.ZodString;
  contentDirectory: z.ZodOptional<z.ZodString>;
  manifest: z.ZodRecord<z.ZodString, z.ZodArray<z.ZodString>>;
  versions: z.ZodRecord<z.ZodString, typeof OcflVersionSchema>;
  fixity: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodRecord<z.ZodString, z.ZodArray<z.ZodString>>>>;
}> = z.strictObject({
  id: z.string().min(1),
  type: z.literal("https://ocfl.io/1.1/spec/#inventory"),
  digestAlgorithm: z.enum(["sha256", "sha512"]),
  head: z.string(),
  contentDirectory: z.string().optional(),
  manifest: z.record(z.string(), z.array(z.string())),
  versions: z.record(z.string(), OcflVersionSchema),
  fixity: z.record(z.string(), z.record(z.string(), z.array(z.string()))).optional(),
});
/** Validated metadata keeps unsupported fixity algorithm labels inert. */
export type OcflInventoryType = z.infer<typeof OcflInventorySchema>;
