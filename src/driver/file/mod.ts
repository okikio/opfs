import { FileSystemError } from "../../error.ts";
import { QueuedWritableFile, validateWritableOptions, type WritableOptionsType } from "../writable.ts";
export type { WritableInspectionType, WritableOptionsType } from "../writable.ts";
import { z } from "zod";

import type { PathType } from "../../path.ts";
import type { FileDriverCapabilitiesType } from "../../schema/types.ts";
import { WriteModeSchema } from "../../schema/mod.ts";

/** Native operations implemented by a file-shaped backend driver. */
export const FileDriverCapabilitiesSchema: z.ZodType<FileDriverCapabilitiesType, FileDriverCapabilitiesType> = z.object(
  {
    /** Backend can materialize file bytes through `readFile()`. */
    read: z.boolean(),
    /** Backend can commit materialized file bytes through `writeFile()`. */
    write: z.boolean(),
    /** Backend can open a native read stream. */
    streamRead: z.boolean(),
    /** Write modes that `writeStream()` can perform natively. */
    streamWriteModes: z.array(WriteModeSchema).readonly(),
    /** Backend can satisfy byte ranges without whole-file materialization. */
    rangeRead: z.boolean(),
    /** Backend can copy one entry through a native route. */
    copy: z.boolean(),
    /** Backend can move or rename one entry through a native route. */
    move: z.boolean(),
    /** Backend exposes a long-lived asynchronous positional writer. */
    positionalWrite: z.boolean(),
    /** Backend exposes a synchronous random-access file resource. */
    syncAccess: z.boolean(),
  },
).strict();

export type { FileDriverCapabilitiesType } from "../../schema/types.ts";

/** Portable file metadata returned by a file driver. */
interface FileDriverFileStatType {
  /** Portable discriminator for file metadata. */
  readonly kind: "file";
  /** File length in bytes. */
  readonly size: number;
  /** Last-modified Unix epoch milliseconds. */
  readonly lastModified: number;
  /** Media type, or an empty string when the backend does not know one. */
  readonly mediaType: string;
}

/** Portable directory metadata returned by a file driver. */
interface FileDriverDirectoryStatType {
  /** Portable discriminator for directory metadata. */
  readonly kind: "directory";
  /** Last-modified Unix epoch milliseconds when the backend can observe it. */
  readonly lastModified?: number;
}
import {
  defineDriver,
  DriverPlanInputSchema,
  type DriverPlanInputType,
  DriverPlanSchema,
  type DriverPlanType,
} from "../definition.ts";
import type {
  DefineFileDriverOptionsType,
  FileBackend,
  FileDriver,
  FileDriverCopyOptionsType,
  FileDriverMoveOptionsType,
  FileDriverReadOptionsType,
  FileDriverSignalOptionsType,
  FileDriverWriteOptionsType,
} from "./types.ts";

/** Creates the default file-driver preflight result. */
function createFilePlan(input: DriverPlanInputType): DriverPlanType {
  const request = DriverPlanInputSchema.parse(input);
  return DriverPlanSchema.parse({
    operation: request.operation,
    supported: true,
    support: "native",
    problems: [],
    actions: [],
  });
}

/**
 * Creates an independently usable file driver over native file mechanics.
 *
 * Adapters can delegate their primitive methods to this driver while retaining
 * adapter-specific route declarations and facade policy above it.
 *
 * @example Wrap native file mechanics before creating a filesystem adapter.
 * ```ts
 * import { defineFileDriver } from "@okikio/opfs/driver/file";
 *
 * const driver = defineFileDriver(backend, {
 *   name: "custom-node-like",
 *   limits: [],
 * });
 * ```
 */
export function defineFileDriver(backend: FileBackend, options: DefineFileDriverOptionsType): FileDriver {
  options = { ...options }; // Callbacks and policy flags belong to this configured instance.
  const capabilities = FileDriverCapabilitiesSchema.parse(backend.capabilities);
  if (backend.hostProfile !== undefined) {
    Object.freeze(capabilities.streamWriteModes);
    Object.freeze(capabilities);
  }
  const admit = (input: DriverPlanInputType): void => {
    const result = backend.admit?.(input);
    if (result !== undefined && !result.supported) {
      throw new FileSystemError(
        "not-supported",
        input.operation,
        input.path,
        result.problems.map((problem) => problem.message).join(" "),
        result,
      );
    }
  };
  const base = defineDriver({
    ...options,
    name: options.name || backend.name,
    kind: "file",
    provides: options.provides ?? [
      "stat",
      ...(capabilities.read ? ["read"] : []),
      ...(capabilities.write ? ["write"] : []),
      "list",
      ...(backend.hostProfile?.readOnly ? [] : ["mkdir", "remove"]),
      ...(backend.openReadStream === undefined ? [] : ["stream-read"]),
      ...(backend.writeStream === undefined || capabilities.streamWriteModes.length === 0 ? [] : ["stream-write"]),
      ...(backend.copy === undefined || !capabilities.copy ? [] : ["copy"]),
      ...(backend.move === undefined || !capabilities.move ? [] : ["move"]),
      ...(backend.openWritableFile === undefined || !capabilities.positionalWrite ? [] : ["positional-write"]),
      ...(backend.openSyncFile === undefined || !capabilities.syncAccess ? [] : ["sync-access"]),
    ],
    ownership: options.ownership ??
      (backend.dispose === undefined ? "none" : options.disposeBackend ? "owned" : "borrowed"),
    plan: (input) => {
      const planned = (options.plan ?? createFilePlan)(input);
      const admitted = backend.admit?.(input);
      if (admitted === undefined) return planned;
      return {
        ...planned,
        supported: planned.supported && admitted.supported,
        support: planned.supported && admitted.supported ? planned.support : "unsupported",
        problems: [...planned.problems, ...admitted.problems],
        actions: [...planned.actions, ...admitted.actions],
      };
    },
    ...(options.disposeBackend && backend.dispose !== undefined ? { dispose: () => backend.dispose!() } : {}),
  });
  return {
    ...base,
    kind: "file",
    capabilities,
    ...(backend.admit === undefined ? {} : { admit: backend.admit.bind(backend) }),
    ...(backend.hostProfile === undefined ? {} : { hostProfile: backend.hostProfile }),
    ...(backend.publication === undefined ? {} : { publication: backend.publication }),
    ...(backend.reserve === undefined ? {} : {
      reserve: async (path: PathType, options?: FileDriverSignalOptionsType) => {
        admit({ operation: "write", path });
        await backend.reserve!(path, options);
      },
    }),
    ...(backend.entry === undefined
      ? {}
      : { entry: (path: PathType, options?: FileDriverSignalOptionsType) => backend.entry!(path, options) }),
    ...(backend.entries === undefined
      ? {}
      : { entries: (path: PathType, options?: FileDriverSignalOptionsType) => backend.entries!(path, options) }),
    stat: (path, requestOptions) => backend.stat(path, requestOptions),
    readFile: (path, requestOptions) => backend.readFile(path, requestOptions),
    writeFile: async (path, data, requestOptions) => {
      admit({ operation: "write", path, mode: requestOptions.mode, source: "bytes" });
      await backend.writeFile(path, data, requestOptions);
    },
    readDir: (path, requestOptions) => backend.readDir(path, requestOptions),
    createDir: async (path, requestOptions) => {
      admit({ operation: "write", path });
      await backend.createDir(path, requestOptions);
    },
    remove: async (path, requestOptions) => {
      admit({ operation: "remove", path });
      await backend.remove(path, requestOptions);
    },
    ...(backend.openReadStream === undefined ? {} : {
      openReadStream: (path: PathType, requestOptions?: FileDriverReadOptionsType) =>
        backend.openReadStream!(path, requestOptions),
    }),
    ...(backend.writeStream === undefined ? {} : {
      writeStream: async (
        path: PathType,
        source: ReadableStream<Uint8Array>,
        requestOptions: FileDriverWriteOptionsType,
      ) => {
        admit({ operation: "write", path, source: "stream", mode: requestOptions.mode });
        await backend.writeStream!(path, source, requestOptions);
      },
    }),
    ...(backend.copy === undefined ? {} : {
      copy: async (source: PathType, destination: PathType, requestOptions: FileDriverCopyOptionsType) => {
        admit({
          operation: "copy",
          path: source,
          destination,
          overwrite: requestOptions.overwrite,
          preserve: requestOptions.preserve,
          exclusive: requestOptions.exclusive,
        });
        await backend.copy!(source, destination, requestOptions);
      },
    }),
    ...(backend.move === undefined ? {} : {
      move: async (source: PathType, destination: PathType, requestOptions: FileDriverMoveOptionsType) => {
        admit({
          operation: "move",
          path: source,
          destination,
          overwrite: requestOptions.overwrite,
          preserve: requestOptions.preserve,
          exclusive: requestOptions.exclusive,
        });
        await backend.move!(source, destination, requestOptions);
      },
    }),
    ...(backend.openWritableFile === undefined ? {} : {
      openWritableFile: async (path: PathType, options?: WritableOptionsType) => {
        admit({ operation: "write", path, mode: "update" });
        if (!capabilities.positionalWrite) {
          throw new FileSystemError(
            "not-supported",
            "open-writable-file",
            path,
            "Driver does not admit positional writes.",
          );
        }
        validateWritableOptions(options);
        const file = await backend.openWritableFile!(path, options);
        try {
          return file instanceof QueuedWritableFile ? file : new QueuedWritableFile(file, options);
        } catch (error) {
          await file.abort(error);
          throw error;
        }
      },
    }),
    ...(backend.openSyncFile === undefined ? {} : {
      openSyncFile: async (path: PathType) => {
        admit({ operation: "write", path, mode: "update" });
        if (!capabilities.syncAccess) {
          throw new FileSystemError(
            "not-supported",
            "open-sync-file",
            path,
            "Driver does not admit synchronous mutation.",
          );
        }
        return await backend.openSyncFile!(path);
      },
    }),
    ...(options.disposeBackend && backend.dispose !== undefined ? { dispose: () => backend.dispose!() } : {}),
  };
}

export type {
  DefineFileDriverOptionsType,
  DriverSyncFile,
  DriverWritableFile,
  FileBackend,
  FileDriver,
  FileDriverCopyOptionsType,
  FileDriverDirectoryEntryType,
  FileDriverMoveOptionsType,
  FileDriverReadOptionsType,
  FileDriverSignalOptionsType,
  FileDriverStatType,
  FileDriverWriteOptionsType,
  FileEntryKindType,
  FileEntryType,
  PublicationType,
  RevisionType,
} from "./types.ts";
