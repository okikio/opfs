/** The data and contract types of `mod.ts`, which re-exports the public ones. @module */
import type { FileDriverCapabilitiesType, WriteModeType } from "../../schema/types.ts";
import type { WritableInspectionType, WritableOptionsType } from "../writable.ts";
import type { DefineDriverOptionsType, Driver, DriverPlanInputType, DriverPlanType } from "../definition.ts";
import type { HostProfileType } from "../host.ts";
import type { PathType } from "../../path.ts";

/** Options shared by file-driver operations that can stop early. */
export interface FileDriverSignalOptionsType {
  /**
   * Stops admission of further native work and cancels an open read stream.
   * Already dispatched host operations can complete or leave partial writes;
   * cancellation does not roll back bytes, namespace changes, or publication.
   */
  readonly signal?: AbortSignal;
}

/**
 * Options for a file driver's `read`. `at` and `length` select a byte range; omit both to read the whole file.
 *
 * The facade checks that both are integers before it calls the driver.
 */
export interface FileDriverReadOptionsType extends FileDriverSignalOptionsType {
  /** Zero-based byte offset. */
  readonly at?: number;
  /** Maximum bytes to return. */
  readonly length?: number;
}

/**
 * One exact version of a file's content, as its backend names it.
 *
 * Read it from `fs.stat(path).revision`, then pass it back as `writeFile(path, data, { ifRevision })` so the write
 * replaces only that version. The kind says how the backend compares it: `etag` is an HTTP entity tag (S3, Azure,
 * R2), `generation` a counter that changes on every write (Google Cloud Storage), and `version` an immutable version
 * ID (Backblaze B2 file IDs). Values are opaque: compare them only with the same kind from the same backend.
 *
 * ```ts
 * const stat = await fs.stat("/settings.json");
 * if (stat.kind === "file" && stat.revision) {
 *   await fs.writeFile("/settings.json", next, { ifRevision: stat.revision }); // throws `locked` if it changed
 * }
 * ```
 */
export type RevisionType =
  | { readonly kind: "etag"; readonly value: string }
  | { readonly kind: "generation"; readonly value: string }
  | { readonly kind: "version"; readonly value: string };

/**
 * Options for a file driver's `write`.
 *
 * The facade checks and resolves these before it calls the driver, so a driver receives an explicit `mode`. The driver
 * must keep the meaning of each field: `update` writes at `at`, `truncate` ends the file at the final cursor, and
 * `ifRevision` replaces only that exact version or throws `locked`.
 */
export interface FileDriverWriteOptionsType extends FileDriverSignalOptionsType {
  /** Relationship between incoming bytes and any existing file body. */
  readonly mode: WriteModeType;
  /** Zero-based write offset used by update-style writes. */
  readonly at?: number;
  /** Truncates the file at the final write cursor when supported. */
  readonly truncate?: boolean;
  /** Media type retained when the backend tracks it. */
  readonly mediaType?: string;
  /**
   * Replace only the version with this revision; a missing file or a different revision throws `locked`. Only an
   * adapter that declares `capabilities.revisions` accepts it, and it holds the condition atomically.
   */
  readonly ifRevision?: RevisionType;
}

/**
 * Options for a file driver's native `copy`.
 *
 * `overwrite` is always explicit at this layer. A host copy stages the bytes and renames them into place, so it keeps
 * the old file on failure. `exclusive` asks for a no-replace guarantee across processes, which a host rename can only
 * check cooperatively.
 */
export interface FileDriverCopyOptionsType extends FileDriverSignalOptionsType {
  /** Replaces an existing destination when true. */
  readonly overwrite: boolean;
  /** Native host copy retains staging; use facade preserve:false for an admitted direct-write fallback. */
  readonly preserve?: boolean;
  /** Requires cross-process no-replace. Host rename can only enforce a cooperative precheck. */
  readonly exclusive?: boolean;
}

/**
 * Options for a file driver's native `move`.
 *
 * `overwrite` is always explicit at this layer. `preserve: false` allows a declared best-effort move. `exclusive` asks
 * for a no-replace guarantee across processes, which a host rename can only check cooperatively.
 */
export interface FileDriverMoveOptionsType extends FileDriverSignalOptionsType {
  /** Replaces an existing destination when true. */
  readonly overwrite: boolean;
  /** Explicitly permits a declared best-effort move; native copy still uses its preserving stage route. */
  readonly preserve?: boolean;
  /** Requires cross-process no-replace. Host rename can only enforce a cooperative precheck. */
  readonly exclusive?: boolean;
}

/** Physical entry identity used by structural operations without following aliases. */
export type FileEntryKindType = "file" | "directory" | "link" | "foreign";

/** One no-follow physical child; portable listing rejects unprojectable entries. */
export interface FileEntryType {
  /** Direct child name; traversal resolves it relative to the requested parent. */
  readonly name: string;
  /** Physical entry identity without following a link target. */
  readonly kind: FileEntryKindType;
}

/** Publication guarantees are scoped to one file and exclude outside host path swaps. */
export interface PublicationType {
  /** Failure boundary of the admitted native file-copy route; unsupported is distinct from facade emulation. */
  readonly copy: "preserve" | "best-effort" | "unsupported";
  /** Failure boundary of the admitted native move route; remote copy/delete is only best-effort. */
  readonly move: "preserve" | "best-effort" | "unsupported";
  /** Weakest no-replace guarantee among admitted native operations; unsupported when none is admitted. */
  readonly noReplace: "atomic" | "cooperative" | "unsupported";
  /** Native copy publication guarantee for an absent target; staging and preparation must also be admitted. */
  readonly copyNoReplace?: "atomic" | "cooperative" | "unsupported";
  /** Native move no-replace guarantee; portable rename has only a cooperative precheck. */
  readonly moveNoReplace?: "atomic" | "cooperative" | "unsupported";
  /** Acknowledgement or resource flush boundary; neither promises durable directory replacement by itself. */
  readonly durability: "flush" | "acknowledged";
}

/** One direct child returned by a file-driver directory iterator. */
export interface FileDriverDirectoryEntryType {
  /** Final entry name relative to the requested parent. */
  readonly name: string;
  /** Portable discriminator used by the adapter and facade. */
  readonly kind: "file" | "directory";
}

/**
 * Portable file or directory metadata returned by a file driver.
 *
 * The union stays small because callers only need the portable metadata needed
 * by adapters and filesystem planning, not every runtime-specific detail from a
 * host stat structure.
 */
export type FileDriverStatType =
  | {
    /** Portable discriminator for file metadata. */
    readonly kind: "file";
    /** File length in bytes. */
    readonly size: number;
    /** Last-modified Unix epoch milliseconds. */
    readonly lastModified: number;
    /** Media type, or an empty string when the backend does not know one. */
    readonly mediaType: string;
    /** This exact content version, when the backend names versions. See {@link RevisionType}. */
    readonly revision?: RevisionType | undefined;
  }
  | {
    /** Portable discriminator for directory metadata. */
    readonly kind: "directory";
    /** Last-modified Unix epoch milliseconds when the backend can observe it. */
    readonly lastModified?: number | undefined;
  };

/**
 * Long-lived asynchronous positional file owned by a file driver.
 *
 * This exists for backends that can keep a write handle open across several
 * writes without routing every chunk through `writeFile()`.
 */
export interface DriverWritableFile {
  /** Detached admission/lifecycle accounting when resource queuing is configured. */
  inspect?(): WritableInspectionType;
  /** Writes one chunk at a specific byte offset. */
  write(buffer: ArrayBufferView, options: { readonly at: number }): Promise<void>;
  /**
   * Sets the backend file length in bytes. Shrinking discards the tail and
   * growing makes the new interval read as zero bytes. This direct operation
   * can become visible before close; abort does not promise to restore its tail.
   */
  truncate(size: number): Promise<void>;
  /** Flushes buffered writes to the backend when that concept exists. */
  flush(): Promise<void>;
  /** Closes the long-lived file handle after successful work. */
  close(): Promise<void>;
  /** Aborts the long-lived file handle after failed or cancelled work. */
  abort(reason?: unknown): Promise<void>;
}

/**
 * Synchronous random-access file owned by a file driver.
 *
 * This contract exists for environments such as OPFS sync access handles where
 * the backend can expose low-latency random access without async round-trips.
 */
export interface DriverSyncFile {
  /** Reads into the provided buffer and returns bytes read. */
  read(buffer: ArrayBufferView, options?: { readonly at?: number }): number;
  /** Writes from the provided buffer and returns bytes written. */
  write(buffer: ArrayBufferView, options?: { readonly at?: number }): number;
  /** Returns the current byte length. */
  getSize(): number;
  /** Shrinks or expands the file to one exact size. */
  truncate(size: number): void;
  /** Flushes any pending writes to the backend when that concept exists. */
  flush(): void;
  /** Closes the sync file handle. */
  close(): void;
}

/**
 * Independently useful backend-native file contract.
 *
 * File drivers own real file mechanics. They do not own OPFS path normalization,
 * recursive traversal, facade locks, or higher-level filesystem fallback logic.
 */
export interface FileDriver extends Driver {
  /** File-shaped driver family discriminator. */
  readonly kind: "file";
  /** Native file behaviors the backend can expose directly. */
  readonly capabilities: FileDriverCapabilitiesType;
  /** Actual single-file publication and precondition boundary. */
  readonly publication?: PublicationType;
  /** Immutable deployment-specific host facts when this driver represents a host root. */
  readonly hostProfile?: HostProfileType;
  /** Pure hard admission, independent of an optional advisory planner. */
  admit?(input: DriverPlanInputType): DriverPlanType;
  /** Classifies the physical entry, including links, without following it. */
  entry?(path: PathType, options?: FileDriverSignalOptionsType): Promise<FileEntryKindType | null>;
  /** Lists physical entries for no-follow destructive traversal. */
  entries?(path: PathType, options?: FileDriverSignalOptionsType): AsyncIterableIterator<FileEntryType>;
  /** Returns native metadata for one path, or `null` when it is missing. */
  stat(path: PathType, options?: FileDriverSignalOptionsType): Promise<FileDriverStatType | null>;
  /** Materializes a file body or byte range. */
  readFile(path: PathType, options?: FileDriverReadOptionsType): Promise<Uint8Array>;
  /** Writes one complete file body or update request. */
  writeFile(path: PathType, data: Uint8Array, options: FileDriverWriteOptionsType): Promise<void>;
  /** Lists direct children without facade recursion. */
  readDir(path: PathType, options?: FileDriverSignalOptionsType): AsyncIterableIterator<FileDriverDirectoryEntryType>;
  /** Creates one directory node. */
  mkdir(path: PathType, options?: FileDriverSignalOptionsType): Promise<void>;
  /** Removes one file or directory entry. */
  remove(path: PathType, options?: FileDriverSignalOptionsType): Promise<void>;
  /** Opens a native read stream when the backend supports it. */
  openReadStream?(path: PathType, options?: FileDriverReadOptionsType): Promise<ReadableStream<Uint8Array>>;
  /** Writes a stream natively when the backend supports it. */
  writeStream?(path: PathType, source: ReadableStream<Uint8Array>, options: FileDriverWriteOptionsType): Promise<void>;
  /** Copies one backend-native entry when the backend supports it. */
  copy?(source: PathType, destination: PathType, options: FileDriverCopyOptionsType): Promise<void>;
  /** Moves one backend-native entry when the backend supports it. */
  move?(source: PathType, destination: PathType, options: FileDriverMoveOptionsType): Promise<void>;
  /** Exclusively reserves one empty staging file. The successful caller owns its removal. */
  reserve?(path: PathType, options?: FileDriverSignalOptionsType): Promise<void>;
  /** Opens an admitted long-lived positional writer; its resource owns accepted operation ordering and closure. */
  openWritableFile?(path: PathType, options?: WritableOptionsType): Promise<DriverWritableFile>;
  /** Opens synchronous random access when the backend supports it. */
  openSyncFile?(path: PathType): Promise<DriverSyncFile>;
}

/**
 * File mechanics before configured driver metadata is attached.
 *
 * This lets a concrete runtime implementation focus on backend behavior first.
 * `defineFileDriver()` then adds stable inspection, planning, ownership, and
 * optimization metadata around that behavior.
 */
export interface FileBackend {
  /** Name of the backend, for inspection and messages. */
  readonly name: string;
  /** Operations that the backend supports. */
  readonly capabilities: FileDriverCapabilitiesType;
  /** Actual single-file publication and precondition boundary. */
  readonly publication?: PublicationType;
  /** Immutable deployment-specific host facts when this driver represents a host root. */
  readonly hostProfile?: HostProfileType;
  /** Pure hard admission, independent of an optional advisory planner. */
  admit?(input: DriverPlanInputType): DriverPlanType;
  /** Classifies the physical entry, including links, without following it. */
  entry?(path: PathType, options?: FileDriverSignalOptionsType): Promise<FileEntryKindType | null>;
  /** Lists physical entries for no-follow destructive traversal. */
  entries?(path: PathType, options?: FileDriverSignalOptionsType): AsyncIterableIterator<FileEntryType>;
  /** Reads the entry at `path`, or returns `null` when nothing is there. */
  stat(path: PathType, options?: FileDriverSignalOptionsType): Promise<FileDriverStatType | null>;
  /** Reads a whole file into memory. */
  readFile(path: PathType, options?: FileDriverReadOptionsType): Promise<Uint8Array>;
  /** Writes a whole file in the mode that `options` names. */
  writeFile(path: PathType, data: Uint8Array, options: FileDriverWriteOptionsType): Promise<void>;
  /** Lists the direct children of a directory. */
  readDir(path: PathType, options?: FileDriverSignalOptionsType): AsyncIterableIterator<FileDriverDirectoryEntryType>;
  /** Creates one directory. The parent must exist. */
  mkdir(path: PathType, options?: FileDriverSignalOptionsType): Promise<void>;
  /** Removes one file or one empty directory. */
  remove(path: PathType, options?: FileDriverSignalOptionsType): Promise<void>;
  /** Opens a file as a stream. Leave it out when the backend cannot stream reads. */
  openReadStream?(path: PathType, options?: FileDriverReadOptionsType): Promise<ReadableStream<Uint8Array>>;
  /** Writes a file from a stream. Leave it out when the backend cannot stream writes. */
  writeStream?(path: PathType, source: ReadableStream<Uint8Array>, options: FileDriverWriteOptionsType): Promise<void>;
  /** Copies a file inside the backend. Leave it out when the backend has no native copy. */
  copy?(source: PathType, destination: PathType, options: FileDriverCopyOptionsType): Promise<void>;
  /** Moves an entry inside the backend. Leave it out when the backend has no native move. */
  move?(source: PathType, destination: PathType, options: FileDriverMoveOptionsType): Promise<void>;
  /** Exclusively reserves one empty staging file. The successful caller owns its removal. */
  reserve?(path: PathType, options?: FileDriverSignalOptionsType): Promise<void>;
  /** Opens a writable file session. Leave it out when the backend has none. */
  openWritableFile?(path: PathType, options?: WritableOptionsType): Promise<DriverWritableFile>;
  /** Opens a synchronous file handle. Leave it out when the backend has none. */
  openSyncFile?(path: PathType): Promise<DriverSyncFile>;
  /** Releases what the backend holds. Called when the owning driver closes. */
  dispose?(): void | Promise<void>;
}

/**
 * Options for `defineFileDriver`: the name, ownership, limits and requirements every driver reports, plus an
 * optional backend-specific `plan`. With `disposeBackend`, closing the driver also closes the backend you passed
 * in.
 */
export interface DefineFileDriverOptionsType extends Omit<DefineDriverOptionsType, "kind" | "plan" | "dispose"> {
  /** Optional backend-native planner override. */
  readonly plan?: (input: DriverPlanInputType) => DriverPlanType;
  /** Transfers backend disposal ownership from the caller to the driver. */
  readonly disposeBackend?: boolean;
}
