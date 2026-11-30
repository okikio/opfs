import { z } from "zod";
import { basename, dirname, validateName } from "../path.ts";

/**
 * Canonical virtual path stored and exchanged by adapters.
 *
 * Public path-taking APIs also accept relative and non-canonical input because
 * `normalizePath()` resolves it first. `PathSchema` is for already-normalized
 * values at persistence and adapter seams.
 */
export const PathSchema: z.ZodType<PathType, PathType> = z.string().refine(
  (value: string) =>
    value === "/" || (
      value.startsWith("/") &&
      !value.endsWith("/") &&
      !value.includes("//") &&
      !value.includes("\\") &&
      !value.includes("\0") &&
      value.split("/").slice(1).every((part: string) => part.length > 0 && part !== "." && part !== "..")
    ),
  "Expected a canonical virtual filesystem path.",
);

/**
 * A canonical virtual path, as {@link PathSchema} accepts it: `/`, or `/` followed by non-empty segments
 * with no `.`, `..`, `//`, backslash, NUL or trailing slash.
 *
 * Public calls accept looser input and normalize it first. Use this type at adapter and storage seams, where a value
 * must already be canonical.
 *
 * @example
 * ```ts
 * import { PathSchema } from "@okikio/opfs/schema";
 *
 * console.log(PathSchema.safeParse("/docs/a.txt").success); // true
 * console.log(PathSchema.safeParse("/docs/../a.txt").success); // false
 * ```
 */
export type PathType = import("./types.ts").PathType;

/** Stable non-empty diagnostic name assigned to one adapter implementation. */
export const AdapterNameSchema: z.ZodType<AdapterNameType, AdapterNameType> = z.string().min(1);

/**
 * A non-empty adapter name, such as `memory` or `node`. Errors and inspection reports use it to say which
 * adapter acted.
 */
export type AdapterNameType = import("./types.ts").AdapterNameType;

/**
 * Valid entry kinds exposed by the filesystem facade and every adapter.
 *
 * The package uses the same two kinds as the File System API. Adapters must not
 * invent a third kind for links, database rows, or provider-specific objects.
 */
export const EntryKindSchema: z.ZodType<EntryKindType, EntryKindType> = z.enum(["file", "directory"]);

/**
 * `file` or `directory`, the same two kinds as the File System API. A link or a provider-specific object is not
 * a third kind: adapters show it as one of these two, or not at all.
 */
export type EntryKindType = import("./types.ts").EntryKindType;

/**
 * Execution contexts that can host browser storage access.
 *
 * `worker` is used only when the runtime exposes a generic worker shape but the
 * library cannot prove whether it is dedicated, shared, or service-worker
 * execution. `unknown` means that no supported browser execution context was
 * detected.
 */
export const OpfsContextSchema: z.ZodType<OpfsContextType, OpfsContextType> = z.enum([
  "window",
  "dedicated-worker",
  "shared-worker",
  "service-worker",
  "worker",
  "unknown",
]);

/**
 * The browser context the code runs in, as {@link OpfsContextSchema} names it. `worker` means a worker whose kind
 * cannot be proven; `unknown` means no supported browser context. Synchronous OPFS access needs
 * `dedicated-worker`.
 */
export type OpfsContextType = import("./types.ts").OpfsContextType;

/**
 * Mutation coordination policies supported by {@link createFileSystem}.
 *
 * `auto` uses Web Locks when the current realm exposes them. Otherwise it uses
 * an in-realm FIFO lock. `none` disables library coordination and transfers all
 * concurrency responsibility to the caller or adapter.
 */
export const CoordinationModeSchema: z.ZodType<CoordinationModeType, CoordinationModeType> = z.enum([
  "auto",
  "web-locks",
  "local",
  "none",
]);

/**
 * How {@link createFileSystem} serializes mutations: `auto` (Web Locks when present, else an in-realm lock),
 * `web-locks`, `local` or `none`. With `none`, the caller or the adapter owns all concurrency.
 */
export type CoordinationModeType = import("./types.ts").CoordinationModeType;

/**
 * Write modes shared by the facade and adapters.
 *
 * `replace` starts from an empty file. `append` starts at the current end.
 * `update` preserves existing bytes and starts at the requested byte offset.
 */
export const WriteModeSchema: z.ZodType<WriteModeType, WriteModeType> = z.enum(["replace", "append", "update"]);

/**
 * How a write meets the existing bytes: `replace` starts from an empty file, `append` starts at the current end,
 * and `update` keeps the existing bytes and starts at the requested offset.
 */
export type WriteModeType = import("./types.ts").WriteModeType;

/**
 * How one operation is provided by the selected storage stack.
 *
 * `native` means the immediate backend performs the operation directly.
 * `emulated` means the facade composes weaker primitives. `partitioned` means
 * the logical operation is preserved by splitting one value into multiple
 * provider records or blocks. `unsupported` means no safe implementation is
 * available for the selected stack.
 */
export const SupportModeSchema: z.ZodType<SupportModeType, SupportModeType> = z.enum([
  "native",
  "emulated",
  "partitioned",
  "unsupported",
]);

/**
 * How the storage stack provides one operation: `native` (the backend does it), `emulated` (the facade composes
 * it), `partitioned` (one value is split over several provider records or blocks) or `unsupported`. Plans and
 * metrics report it, so a caller can see the cost before and after a call.
 */
export type SupportModeType = import("./types.ts").SupportModeType;

/**
 * Metrics collection cost selected for one filesystem or protocol client.
 *
 * `basic` counts operations, bytes, failures, and chosen native/emulated paths.
 * `timing` also reads the monotonic clock around operations. `none` removes
 * metrics bookkeeping from hot paths when the caller is measuring raw overhead.
 */
export const MetricsModeSchema: z.ZodType<MetricsModeType, MetricsModeType> = z.enum(["none", "basic", "timing"]);

/**
 * The metrics cost a filesystem pays: `none`, `basic` (counts, bytes, failures and routes) or `timing` (also
 * durations). Pass it as the `metrics` option of {@link createFileSystem}; the default is `basic`.
 */
export type MetricsModeType = import("./types.ts").MetricsModeType;

/**
 * Physical partition policy for backends with a smaller value limit than the
 * logical file size the application wants to expose.
 */
export const PartitionModeSchema: z.ZodType<PartitionModeType, PartitionModeType> = z.enum(["never", "auto", "always"]);

/**
 * When an adapter splits a large value into parts: `never`, `auto` (from the layout's threshold) or
 * `always`. It matters for backends whose value limit is smaller than the files you store.
 */
export type PartitionModeType = import("./types.ts").PartitionModeType;

/**
 * Inspectable physical layout used when one logical file spans provider values.
 *
 * `thresholdBytes` is the logical size where `auto` starts partitioning. When
 * omitted, callers can use `partBytes` as the conservative threshold. `stream`
 * means native stream writes use this layout so input size does not determine
 * facade memory growth.
 */
export const AdapterPartitionSchema: z.ZodType<AdapterPartitionType, AdapterPartitionType> = z.object({
  /** Partitioning policy selected for this adapter. */
  mode: PartitionModeSchema,
  /** Physical part or block size used by the layout. */
  partBytes: z.number().int().positive(),
  /** Logical size where `auto` starts partitioning when the adapter knows it. */
  thresholdBytes: z.number().int().positive().optional(),
  /** Whether streamed writes already use the partitioned layout. */
  stream: z.boolean().optional(),
  /** Maximum physical part or block count when the adapter knows it. */
  maxParts: z.number().int().positive().optional(),
  /** Stable name of the physical layout strategy. */
  layout: z.string().min(1),
}).strict();

/**
 * The partitioned layout an adapter reports: the policy, the part size, the threshold where `auto` starts, the
 * part-count limit and the layout name. `stream: true` means streamed writes use the layout too, so the facade does
 * not have to buffer the whole input.
 */
export type AdapterPartitionType = import("./types.ts").AdapterPartitionType;

/**
 * Optional backend limits that can be inspected before work begins.
 *
 * Missing values mean the adapter cannot state a portable hard limit. They do
 * not mean unlimited. Provider-specific clients can expose additional limits
 * through their own public constants and request planners.
 */
export const AdapterLimitsSchema: z.ZodType<AdapterLimitsType, AdapterLimitsType> = z.object({
  /** Maximum logical file size accepted by this configured adapter. */
  maxFileBytes: z.number().int().positive().optional(),
  /** Maximum materialized value accepted by one physical backend record. */
  maxValueBytes: z.number().int().positive().optional(),
  /** Maximum serialized key size when the backend has one. */
  maxKeyBytes: z.number().int().positive().optional(),
  /** Minimum legal provider part/block size when multipart work is used. */
  minPartBytes: z.number().int().positive().optional(),
  /** Maximum legal provider part/block size. */
  maxPartBytes: z.number().int().positive().optional(),
  /** Maximum provider part/block count for one logical object. */
  maxParts: z.number().int().positive().optional(),
  /** Maximum useful provider concurrency known by this adapter. */
  maxConcurrency: z.number().int().positive().optional(),
  /** Caller policy: maximum provider pages examined by one object namespace scan. */
  maxListPages: z.number().int().positive().optional(),
  /** Caller policy: maximum raw provider entries examined by one object namespace scan. */
  maxListEntries: z.number().int().positive().optional(),
  /** Maximum bytes in one transactional/batched provider mutation. */
  maxBatchBytes: z.number().int().positive().optional(),
}).strict();

/** Portable hard limits known by one configured adapter. */
export type AdapterLimitsType = import("./types.ts").AdapterLimitsType;

/**
 * Performance routes that the filesystem facade can deliberately bypass.
 *
 * Native stream, range, copy, and move routes default to true. Replacement
 * admission delegation defaults to false: the facade validates the destination
 * and the adapter validates it again before publication. Disabling a route
 * selects its fallback where one exists, which also supports differential tests.
 */
export const OptimizationSchema: z.ZodType<OptimizationType, OptimizationType> = z.object({
  /** Use adapter-native streaming reads instead of materialized `readFile()`. */
  streamRead: z.boolean(),
  /** Use adapter-native streaming writes when the requested mode supports them. */
  streamWrite: z.boolean(),
  /** Forward byte ranges directly instead of materializing and slicing locally. */
  rangeRead: z.boolean(),
  /** Use adapter-native/server-side copy instead of read plus write. */
  nativeCopy: z.boolean(),
  /** Use adapter-native move/rename instead of copy then remove. */
  nativeMove: z.boolean(),
  /** Explicitly delegate binary replacement admission to a validating adapter; defaults to false. */
  writeAdmission: z.boolean(),
}).strict();

/** Resolved performance-route policy for one filesystem facade. */
export type OptimizationType = import("./types.ts").OptimizationType;

/**
 * Stable adapter capability description.
 *
 * These flags describe native adapter operations, not operations that the
 * facade can emulate. `streamWriteModes` is intentionally mode-specific: an
 * object store can stream a complete replacement while append/update still
 * require a read-modify-write cycle. `nativeCopy` identifies server-side or
 * host-native copy so the facade does not move bytes through JavaScript when
 * the backend can copy them directly.
 */
export const AdapterCapabilitiesSchema: z.ZodType<AdapterCapabilitiesType, AdapterCapabilitiesType> = z.object({
  /** Adapter can materialize file bytes through `readFile()`. */
  read: z.boolean(),
  /** Adapter can commit materialized file bytes through `writeFile()`. */
  write: z.boolean(),
  /** Adapter can open a native/bounded provider stream without facade materialization. */
  streamRead: z.boolean(),
  /** Write modes that `writeStream()` can perform without facade materialization. */
  streamWriteModes: z.array(WriteModeSchema).readonly(),
  /** Adapter can satisfy byte ranges without reading the complete file first. */
  rangeRead: z.boolean(),
  /** Adapter can copy bytes without routing them through the filesystem facade. */
  nativeCopy: z.boolean(),
  /** Adapter can move/rename through one backend-native operation. */
  nativeMove: z.boolean(),
  /** Adapter exposes a long-lived asynchronous positional writer. */
  positionalWrite: z.boolean(),
  /** Adapter exposes a synchronous random-access file resource. */
  syncAccess: z.boolean(),
  /**
   * Materialized replacement validates destination kind and namespace conflicts
   * before publication. The facade may omit its duplicate destination stat for
   * binary inputs. Absence keeps facade admission; this never covers source
   * acquisition, parent validation, or append/update semantics.
   */
  validatesReplacement: z.boolean().optional(),
  /**
   * File stats carry a `revision`, and writes accept `ifRevision` and hold it atomically: the write replaces only that
   * exact version, or throws `locked`. Absent or false means neither is available.
   */
  revisions: z.boolean().optional(),
});

/**
 * The operations one adapter implements natively. The facade reads these flags to choose a route: a missing native
 * operation is emulated from simpler calls or refused, and {@link FileSystem.plan} reports which one.
 */
export type AdapterCapabilitiesType = import("./types.ts").AdapterCapabilitiesType;

/**
 * Stable error categories exposed by the package.
 *
 * Adapters map runtime-specific failures into these categories so consumers do
 * not need separate branches for DOMException, Deno, Bun, Node, SQL, and
 * document-database error classes.
 */
export const ErrorCodeSchema: z.ZodType<ErrorCodeType, ErrorCodeType> = z.enum([
  "unavailable",
  "not-found",
  "already-exists",
  "type-mismatch",
  "invalid-path",
  "invalid-operation",
  "not-supported",
  "locked",
  "quota-exceeded",
  "permission-denied",
  "aborted",
  "too-large",
  "unknown",
]);

/**
 * The category of a filesystem error, as `FileSystemError.code` reports it. Adapters map runtime, SQL and
 * provider errors into these codes, so one `switch` handles every backend.
 *
 * @example Treat a missing file as empty.
 * ```ts
 * import { createFileSystem, FileSystemError } from "@okikio/opfs";
 * import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";
 *
 * await using files = createFileSystem(createMemoryAdapter(), { disposeAdapter: true });
 * const text = await files.readText("/missing.txt").catch((error) => {
 *   if (error instanceof FileSystemError && error.code === "not-found") return "";
 *   throw error;
 * });
 * console.log(JSON.stringify(text)); // ""
 * ```
 */
export type ErrorCodeType = import("./types.ts").ErrorCodeType;

/** Version stored with record-backed filesystem entries. */
export const RecordVersionSchema: z.ZodType<RecordVersionType, RecordVersionType> = z.literal(1);

/**
 * The format version stored in every record of a record-store adapter, now always `1`. A record with another
 * version fails validation instead of being read with the wrong layout.
 */
export type RecordVersionType = import("./types.ts").RecordVersionType;

/**
 * Fields shared by every persisted record-store entry.
 *
 * The virtual path is the durable identity. `parent` is stored separately so
 * document and SQL backends can list one directory without scanning every
 * record or reconstructing parents from strings.
 */
const RecordBaseSchema = z.object({
  /** Persistence format version used to reject incompatible record layouts. */
  version: RecordVersionSchema,
  /** Canonical virtual path and durable logical record identity. */
  path: PathSchema,
  /** Canonical direct-parent path indexed by listing-oriented backends. */
  parent: PathSchema,
  /** Final path segment presented by directory iteration. */
  name: z.string(),
  /** Last modification time represented as Unix epoch milliseconds. */
  lastModified: z.number().int().nonnegative(),
});

/** Checks durable identity without normalizing hostile metadata into another path. */
function recordIdentity(record: { path: string; parent: string; name: string; kind: string }): boolean {
  if (record.path === "/") return record.kind === "directory" && record.parent === "/" && record.name === "";
  try {
    return validateName(record.name) === basename(record.path) && record.parent === dirname(record.path);
  } catch {
    return false;
  }
}

/** Checks canonical base64 and its advertised size before allocating decoded bytes. */
function recordData(record: { data: string; size: number }): boolean {
  const data = record.data;
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (data.length % 4 !== 0 || data.length / 4 * 3 - padding !== record.size) return false;
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) return false;
  // Canonical padding bits must be zero; tolerant decoders otherwise accept aliases.
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const last = alphabet.indexOf(data[data.length - padding - 1] ?? "");
  return padding === 0 || (last >= 0 && (last & (padding === 2 ? 15 : 3)) === 0);
}

/** Persisted directory record used by record-store adapters. */
const DirectoryRecordObjectSchema = RecordBaseSchema.extend({
  /** Discriminator that prevents a directory row from carrying file bytes. */
  kind: z.literal("directory"),
});

/** Persisted directory validator with an explicit public type boundary. */
export const DirectoryRecordSchema: z.ZodType<DirectoryRecordType, DirectoryRecordType> = DirectoryRecordObjectSchema
  .refine(recordIdentity, "Record path, parent and name must agree.");

/**
 * One directory row of a record-store adapter (RxDB, unstorage, db0 or Drizzle). `path`, `parent` and
 * `name` must agree, so a hostile row cannot claim one path and list under another.
 */
export type DirectoryRecordType = import("./types.ts").DirectoryRecordType;

/** Persisted file record used by record-store adapters. */
const FileRecordObjectSchema = RecordBaseSchema.extend({
  /** Discriminator that selects the file-record branch. */
  kind: z.literal("file"),
  /** Base64 file body used by JSON/document/SQL-compatible record stores. */
  data: z.string(),
  /** Decoded byte length retained without re-decoding `data` during stat calls. */
  size: z.number().int().nonnegative(),
  /** Media type retained by backends that can preserve file metadata. */
  mediaType: z.string(),
});

/** Persisted file validator with an explicit public type boundary. */
export const FileRecordSchema: z.ZodType<FileRecordType, FileRecordType> = FileRecordObjectSchema
  .refine(recordIdentity, "Record path, parent and name must agree.")
  .refine(recordData, "File data must be canonical base64 with the declared decoded size.");

/** Listing metadata validates identity without requiring or decoding a file body. */
export const RecordMetadataSchema: z.ZodType<RecordMetadataType, RecordMetadataType> = z.discriminatedUnion("kind", [
  DirectoryRecordObjectSchema,
  FileRecordObjectSchema.omit({ data: true }),
]).refine(recordIdentity, "Record path, parent and name must agree.");

/** Validated listing metadata with no file body. */
export type RecordMetadataType = import("./types.ts").RecordMetadataType;

/**
 * One file row of a record-store adapter. `data` holds the bytes as canonical base64, and `size` is their
 * decoded length; a row whose data does not decode to exactly `size` bytes fails validation.
 */
export type FileRecordType = import("./types.ts").FileRecordType;

/**
 * Persisted record format shared by RxDB, unstorage, db0, and Drizzle record drivers.
 *
 * File bytes use base64 text because every target ecosystem can preserve JSON
 * strings. This costs about one third more storage than raw bytes. Native file
 * adapters do not use this format.
 */
const RecordUnionSchema = z.discriminatedUnion("kind", [
  DirectoryRecordObjectSchema,
  FileRecordObjectSchema,
]).refine(recordIdentity, "Record path, parent and name must agree.")
  .refine((record) => record.kind === "directory" || recordData(record), "File data must match its decoded size.");

/** Persisted record validator with an explicit public type boundary. */
export const RecordSchema: z.ZodType<RecordType, RecordType> = RecordUnionSchema;

/**
 * One row of a record-store adapter: a {@link DirectoryRecordType} or a {@link FileRecordType}, told apart by
 * `kind`. Base64 file data costs about one third more space than raw bytes, but every target store keeps JSON
 * strings.
 *
 * @example
 * ```ts
 * import { RecordSchema } from "@okikio/opfs/schema";
 *
 * const row = RecordSchema.parse({
 *   version: 1,
 *   kind: "file",
 *   path: "/a.txt",
 *   parent: "/",
 *   name: "a.txt",
 *   lastModified: 0,
 *   data: "aGk=",
 *   size: 2,
 *   mediaType: "text/plain",
 * });
 * if (row.kind === "file") console.log(row.size); // 2
 * ```
 */
export type RecordType = import("./types.ts").RecordType;

/** SQL dialects currently exposed by db0's public Database contract. */
export const Db0DialectSchema: z.ZodType<Db0DialectType, Db0DialectType> = z.enum([
  "mysql",
  "postgresql",
  "sqlite",
  "libsql",
]);

/**
 * A SQL dialect that db0's `Database` reports: `mysql`, `postgresql`, `sqlite` or `libsql`. The db0
 * driver uses it to choose identifier quoting and table DDL.
 */
export type Db0DialectType = import("./types.ts").Db0DialectType;

/** Safe unqualified SQL identifier used for adapter-owned table names. */
export const SqlIdentifierSchema: z.ZodType<SqlIdentifierType, SqlIdentifierType> = z.string().regex(
  /^[A-Za-z_][A-Za-z0-9_]*$/,
);

/**
 * An unqualified SQL table name: a letter or `_`, then letters, digits or `_`. The db0 and D1 drivers check
 * the `table` option against it before they put the name into SQL, because SQL parameters cannot bind identifiers.
 */
export type SqlIdentifierType = import("./types.ts").SqlIdentifierType;

/**
 * The storage family of a driver: `file` (host or browser files), `record` (one row per entry) or `object`
 * (object stores such as S3). The family decides which adapter can wrap the driver.
 */
export const DriverKindSchema: z.ZodType<DriverKindType, DriverKindType> = z.enum(["file", "record", "object"]);

/**
 * The storage family of a driver. See {@link DriverKindSchema}.
 */
export type DriverKindType = import("./types.ts").DriverKindType;

/**
 * Why a limit exists: `hard` (the provider or format cannot go past it), `policy` (a caller or implementation
 * choice you can change) or `dynamic` (known only after a probe, so it may have no value yet).
 */
export const LimitKindSchema: z.ZodType<LimitKindType, LimitKindType> = z.enum(["hard", "policy", "dynamic"]);

/**
 * Why a limit exists. See {@link LimitKindSchema}.
 */
export type LimitKindType = import("./types.ts").LimitKindType;

/**
 * Who set a limit's value: the `provider`, this `implementation`, the `user` through an option, or a live
 * `probe`. Use it to tell a ceiling you must accept from one you can raise.
 */
export const LimitSourceSchema: z.ZodType<LimitSourceType, LimitSourceType> = z.enum([
  "provider",
  "implementation",
  "user",
  "probe",
]);

/**
 * Who set a limit's value. See {@link LimitSourceSchema}.
 */
export type LimitSourceType = import("./types.ts").LimitSourceType;

/**
 * The unit of a limit's value: `bytes`, `count`, `milliseconds` or `operations`.
 */
export const LimitUnitSchema: z.ZodType<LimitUnitType, LimitUnitType> = z.enum([
  "bytes",
  "count",
  "milliseconds",
  "operations",
]);

/**
 * The unit of a limit's value. See {@link LimitUnitSchema}.
 */
export type LimitUnitType = import("./types.ts").LimitUnitType;

/**
 * One inspectable storage limit with explicit provenance.
 *
 * A hard provider limit is not interchangeable with a project safety policy or
 * a user-selected ceiling. `value` can be absent only for a dynamic limit whose
 * current value has not been probed.
 */
export const LimitSchema: z.ZodType<LimitType, LimitType> = z.object({
  /** Stable machine-readable limit code. */
  code: z.string().min(1),
  /** Whether the limit is hard, policy-driven, or dynamic. */
  kind: LimitKindSchema,
  /** Layer that supplied the limit value. */
  source: LimitSourceSchema,
  /** Unit used by the numeric value. */
  unit: LimitUnitSchema,
  /** Current numeric limit when known. */
  value: z.number().nonnegative().optional(),
  /** Human-readable context for diagnostics. */
  detail: z.string().min(1).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.value === undefined && value.kind !== "dynamic") {
    ctx.addIssue({ code: "custom", message: "Only dynamic limits can omit their current value." });
  }
});

/**
 * One limit a driver reports from `inspect()` or attaches to a plan problem. Only a `dynamic` limit may omit its
 * `value`. Match limits by `code`; `detail` is for people.
 */
export type LimitType = import("./types.ts").LimitType;

/**
 * Whether a driver requirement is met: `available`, `missing` or `unknown` (not checked yet, for example before
 * a probe).
 */
export const RequirementStateSchema: z.ZodType<RequirementStateType, RequirementStateType> = z.enum([
  "available",
  "missing",
  "unknown",
]);

/**
 * Whether a driver requirement is met. See {@link RequirementStateSchema}.
 */
export type RequirementStateType = import("./types.ts").RequirementStateType;

/**
 * One runtime, provider, permission, or configuration requirement.
 *
 * Definitions can report `unknown` before probing. Configured drivers should
 * prefer `available` or `missing` when the state is already known.
 */
export const RequirementSchema: z.ZodType<RequirementType, RequirementType> = z.object({
  /** Stable machine-readable requirement code. */
  code: z.string().min(1),
  /** Current known availability state. */
  state: RequirementStateSchema,
  /** Concrete reason when the requirement is missing. */
  reason: z.string().min(1).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.state === "missing" && value.reason === undefined) {
    ctx.addIssue({ code: "custom", message: "Missing requirements need a concrete reason." });
  }
});

/**
 * One thing a driver needs, such as a runtime API, a permission or a credential, and whether it is there. A
 * `missing` requirement always has a `reason`.
 */
export type RequirementType = import("./types.ts").RequirementType;

/** Ownership state for one configured driver backend resource. */
export const DriverOwnershipSchema: z.ZodType<DriverOwnershipType, DriverOwnershipType> = z.enum([
  "none",
  "borrowed",
  "owned",
]);

/** A validated configured-driver backend ownership state. */
export type DriverOwnershipType = import("./types.ts").DriverOwnershipType;

/**
 * One independently controllable driver optimization.
 *
 * `changesBehavior` means request count, failure timing, storage layout,
 * consistency, atomicity, or another observable property can differ when the
 * optimization is enabled. Such optimizations must be disableable.
 */
export const DriverOptimizationSchema: z.ZodType<DriverOptimizationType, DriverOptimizationType> = z.object({
  /** Stable machine-readable optimization code. */
  code: z.string().min(1),
  /** Current enabled state. */
  enabled: z.boolean(),
  /** Whether this optimization changes observable behavior. */
  changesBehavior: z.boolean(),
  /** Whether callers can turn this optimization off. */
  disableable: z.boolean(),
  /** Human-readable detail for diagnostics or documentation. */
  detail: z.string().min(1).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.changesBehavior && !value.disableable) {
    ctx.addIssue({ code: "custom", message: "Behavior-changing optimizations must be disableable." });
  }
});

/**
 * One optimization a driver reports, and whether it is on. An optimization that changes observable behavior, such
 * as request count, layout or atomicity, must be one you can turn off.
 */
export type DriverOptimizationType = import("./types.ts").DriverOptimizationType;
