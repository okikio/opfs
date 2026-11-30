/**
 * OPFS-shaped filesystem APIs over explicit storage drivers and adapters.
 *
 * The public storage path is:
 *
 * ```text
 * protocol/native API -> client -> driver -> adapter -> FileSystemType
 *                                                    |
 *                                                    `-> bridge -> ecosystem
 * ```
 *
 * A client owns a wire protocol when one exists. A driver owns independently
 * useful backend behavior, requirements, limits, optimizations, planning, and
 * physical metrics. An adapter translates that driver into the small portable
 * filesystem primitive set. `FileSystemType` owns path semantics, coordination,
 * recursive operations, fallbacks, and OPFS-shaped handles. Reverse ecosystem
 * contracts live under explicit `bridge/*` subpaths.
 *
 * `openFileSystem()` is the browser convenience path. It acquires the native
 * OPFS root, creates the OPFS file driver and adapter, then returns the same
 * `FileSystemType` used by every other backend. Importing this root module does
 * not open storage or import server/provider integrations.
 *
 * @example Use native browser OPFS.
 * ```ts
 * import { openFileSystem } from "@okikio/opfs";
 *
 * const fileSystem = await openFileSystem();
 * await fileSystem.writeFile("/cache/result.json", "{}", { parents: true });
 * ```
 *
 * @example Compose an injected backend.
 * ```ts
 * import { createFileSystem } from "@okikio/opfs";
 * import { createMemoryDriver } from "@okikio/opfs/driver/memory";
 * import { createRecordAdapter } from "@okikio/opfs/adapter/record";
 *
 * const driver = createMemoryDriver();
 * const fileSystem = createFileSystem(createRecordAdapter(driver));
 * await fileSystem.writeFile("/hello.txt", "hello", { parents: true });
 * ```
 *
 * @module
 */

export { createFileSystem } from "./src/filesystem/mod.ts";
export { openFileSystem } from "./src/backend/opfs/adapter.ts";
export { FileSystemError, getErrorMessage, getErrorName, toFileSystemError } from "./src/error.ts";
export { getOpfsContext } from "./src/browser/context.ts";
export { probeOpfs } from "./src/browser/probe.ts";
export { WritableFileStream } from "./src/filesystem/handle.ts";
export type {
  CopyOptionsType,
  DirectoryEntryType,
  DirectoryOptionsType,
  DirectoryStatType,
  EmptyDirectoryOptionsType,
  ExistsOptionsType,
  FileOptionsType,
  FileStatType,
  FileSystemType,
  MakeDirectoryOptionsType,
  MoveOptionsType,
  OpenSyncFileOptionsType,
  OpenWritableFileOptionsType,
  ReadOptionsType,
  ReadTextOptionsType,
  RemoveOptionsType,
  SignalOptionsType,
  StatType,
  WalkEntryType,
  WalkOptionsType,
  WriteOptionsType,
} from "./src/filesystem/types.ts";
export type { HostProfileType } from "./src/driver/host.ts";
export type { AdapterType, FileSystemOptionsType } from "./src/adapter/definition.ts";
export type { OpenFileSystemOptionsType } from "./src/backend/opfs/adapter.ts";
export type {
  CreateWritableOptionsType,
  DirectoryHandleType,
  FileHandleType,
  HandleCreateOptionsType,
  HandleRemoveOptionsType,
  HandleType,
  WritableChunkType,
  WritableFileStreamType,
  WriteCommandType,
} from "./src/filesystem/handle.ts";
export type { SyncFileType } from "./src/filesystem/sync.ts";
export type { WritableFileType } from "./src/filesystem/writable.ts";
export type { WriteDataType } from "./src/stream/mod.ts";
export type { BrowserGlobalType } from "./src/browser/context.ts";
export type {
  OpfsDirectoryChildHandleType,
  OpfsDirectoryHandleType,
  OpfsDriverType,
  OpfsFileHandleType,
  OpfsWritableFileStreamType,
} from "./src/backend/opfs/driver.ts";
export type {
  FileDriverCopyOptionsType,
  FileDriverDirectoryEntryType,
  FileDriverMoveOptionsType,
  FileDriverReadOptionsType,
  FileDriverSignalOptionsType,
  FileDriverStatType,
  FileDriverSyncFileType,
  FileDriverType,
  FileDriverWritableFileType,
  FileDriverWriteOptionsType,
  FileEntryKindType,
  FileEntryType,
  PublicationType,
  RevisionType,
  WritableInspectionType,
  WritableOptionsType,
} from "./src/driver/file.ts";
export type {
  AdapterCapabilitiesType,
  AdapterLimitsType,
  AdapterPartitionType,
  CoordinationModeType,
  DriverKindType,
  DriverOptimizationType,
  DriverOwnershipType,
  EntryKindType,
  ErrorCodeType,
  FileDriverCapabilitiesType,
  LimitKindType,
  LimitSourceType,
  LimitType,
  LimitUnitType,
  MetricsModeType,
  OpfsContextType,
  OptimizationType,
  PartitionModeType,
  PathType,
  RequirementStateType,
  RequirementType,
  SupportModeType,
  WriteModeType,
} from "./src/schema/types.ts";
export type {
  ActionKindType,
  ActionType,
  DriverInspectionType,
  DriverOperationType,
  DriverPlanInputType,
  DriverPlanType,
  DriverType,
  ProblemLayerType,
  ProblemSeverityType,
  ProblemType,
} from "./src/driver/definition.ts";
export type { AdapterInspectionType, InspectionType, SupportType, WriteSupportType } from "./src/capability.ts";
export type { DriverMetricsType, MetricEntryType, MetricOperationType, MetricsType } from "./src/metrics.ts";
export type {
  CopyPlanInputType,
  MovePlanInputType,
  PlanInputType,
  PlanOperationType,
  PlanType,
  ReadPlanInputType,
  WritePlanInputType,
  WriteSourceType,
} from "./src/plan.ts";
export type { OpfsCapabilitiesType, OpfsProbeErrorType, OpfsStorageEstimateType } from "./src/browser/probe.ts";
