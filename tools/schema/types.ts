/**
 * Write the TypeScript types that mirror the package's Zod schemas: `deno run tools/schema/types.ts [--check]`.
 *
 * Zod schemas are the runtime source of truth. Some consumers need the same shapes as plain types without
 * importing Zod, so `build:schema` compiles each schema listed below into one generated module, and
 * `check:schema` fails when that module no longer matches its schemas. Add a schema here when it becomes part
 * of the public data contract.
 *
 * @module
 */
import { compileSchemas, type SchemaEntryType } from "./compiler.ts";
import {
  AdapterCapabilitiesSchema,
  AdapterLimitsSchema,
  AdapterNameSchema,
  AdapterPartitionSchema,
  CoordinationModeSchema,
  Db0DialectSchema,
  DirectoryRecordSchema,
  DriverKindSchema,
  DriverOptimizationSchema,
  DriverOwnershipSchema,
  EntryKindSchema,
  ErrorCodeSchema,
  FileRecordSchema,
  LimitKindSchema,
  LimitSchema,
  LimitSourceSchema,
  LimitUnitSchema,
  MetricsModeSchema,
  OpfsContextSchema,
  OptimizationSchema,
  PartitionModeSchema,
  PathSchema,
  RecordMetadataSchema,
  RecordSchema,
  RecordVersionSchema,
  RequirementSchema,
  RequirementStateSchema,
  SqlIdentifierSchema,
  SupportModeSchema,
  WriteModeSchema,
} from "../../src/schema/mod.ts";
import { FileDriverCapabilitiesSchema } from "../../src/driver/file/mod.ts";
import { RecordDriverCapabilitiesSchema, RecordReplacementSchema } from "../../src/driver/record.ts";
import { ObjectDriverCapabilitiesSchema } from "../../src/driver/object.ts";
import { RequestPolicySchema } from "../../src/client/request.ts";
import { IntegrationDirectionSchema, IntegrationDirectionsSchema } from "../../src/integration/definition.ts";
import { S3AddressingSchema, S3CredentialsSchema } from "../../src/backend/s3/client.ts";
import { AzureStorageVersionSchema } from "../../src/backend/azure/client.ts";

const entries = [
  [PathSchema, "PathType"],
  [AdapterNameSchema, "AdapterNameType"],
  [EntryKindSchema, "EntryKindType"],
  [OpfsContextSchema, "OpfsContextType"],
  [CoordinationModeSchema, "CoordinationModeType"],
  [WriteModeSchema, "WriteModeType"],
  [SupportModeSchema, "SupportModeType"],
  [MetricsModeSchema, "MetricsModeType"],
  [PartitionModeSchema, "PartitionModeType"],
  [AdapterPartitionSchema, "AdapterPartitionType"],
  [AdapterLimitsSchema, "AdapterLimitsType"],
  [OptimizationSchema, "OptimizationType"],
  [AdapterCapabilitiesSchema, "AdapterCapabilitiesType"],
  [ErrorCodeSchema, "ErrorCodeType"],
  [RecordVersionSchema, "RecordVersionType"],
  [DirectoryRecordSchema, "DirectoryRecordType"],
  [FileRecordSchema, "FileRecordType"],
  [RecordSchema, "RecordType"],
  [RecordMetadataSchema, "RecordMetadataType"],
  [Db0DialectSchema, "Db0DialectType"],
  [SqlIdentifierSchema, "SqlIdentifierType"],
  [DriverKindSchema, "DriverKindType"],
  [LimitKindSchema, "LimitKindType"],
  [LimitSourceSchema, "LimitSourceType"],
  [LimitUnitSchema, "LimitUnitType"],
  [LimitSchema, "LimitType"],
  [RequirementStateSchema, "RequirementStateType"],
  [RequirementSchema, "RequirementType"],
  [DriverOwnershipSchema, "DriverOwnershipType"],
  [DriverOptimizationSchema, "DriverOptimizationType"],
  [FileDriverCapabilitiesSchema, "FileDriverCapabilitiesType"],
  [RecordReplacementSchema, "RecordReplacementType"],
  [RecordDriverCapabilitiesSchema, "RecordDriverCapabilitiesType"],
  [ObjectDriverCapabilitiesSchema, "ObjectDriverCapabilitiesType"],
  [RequestPolicySchema, "RequestPolicyType"],
  [IntegrationDirectionSchema, "IntegrationDirectionType"],
  [IntegrationDirectionsSchema, "IntegrationDirectionsType"],
  [S3AddressingSchema, "S3AddressingType"],
  [S3CredentialsSchema, "S3CredentialsType"],
  [AzureStorageVersionSchema, "AzureStorageVersionType"],
] as const satisfies readonly (readonly [SchemaEntryType["schema"], string])[];

const content = compileSchemas(entries.map(([schema, name]) => ({ schema, name })));
const target = new URL("../../src/schema/types.ts", import.meta.url);
const check = Deno.args.includes("--check");

if (check) {
  let current = "";
  try {
    current = await Deno.readTextFile(target);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
  if (current !== content) {
    console.error("src/schema/types.ts is stale. Run `mise run build:schema`.");
    Deno.exit(1);
  }
} else {
  await Deno.writeTextFile(target, content);
}
