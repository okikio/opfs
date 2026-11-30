/** The data and contract types of `driver.ts`, which re-exports the public ones. @module */
import type { DriverSyncFile, FileDriver } from "../../driver/file/mod.ts";

/**
 * Staged writable operations used by the OPFS driver.
 *
 * This structural contract intentionally models only the methods the driver
 * calls. It avoids requiring consumers, Deno, Node, or Bun to install ambient
 * File System Access API declarations merely to import or type-check the
 * package.
 *
 * A browser-native `FileSystemWritableFileStream` satisfies this shape.
 */
export interface OpfsWritableFileStream {
  /** Writes ArrayBuffer-backed bytes or one explicit-position byte write into the staged file. */
  write(
    data:
      | Uint8Array<ArrayBuffer>
      | {
        readonly type: "write";
        readonly position: number;
        readonly data: Uint8Array<ArrayBuffer>;
      },
  ): Promise<void>;
  /** Moves the staged stream cursor to an absolute byte position. */
  seek(position: number): Promise<void>;
  /** Changes the staged file length. */
  truncate(size: number): Promise<void>;
  /** Commits the staged file and releases the browser file lock. */
  close(): Promise<void>;
  /** Discards the staged file when possible and releases the browser file lock. */
  abort(reason?: unknown): Promise<void>;
}

/**
 * File handle operations required by the OPFS driver.
 *
 * The contract is structural rather than an alias to the browser-global
 * `FileSystemFileHandle`. This keeps the package importable in runtimes whose
 * TypeScript libraries do not declare the File System Access API while still
 * accepting the real browser handle without wrapping it.
 */
export interface OpfsFileHandle {
  /** Native File System API discriminator. */
  readonly kind: "file";
  /** Native direct-entry name. */
  readonly name: string;
  /** Returns the browser's immutable file snapshot. */
  getFile(): Promise<File>;
  /** Opens the browser's staged writable stream. */
  createWritable(options?: { readonly keepExistingData?: boolean }): Promise<OpfsWritableFileStream>;
  /** Opens worker-only synchronous access when this realm exposes it. */
  createSyncAccessHandle?: () => Promise<DriverSyncFile>;
}

/**
 * Common child-handle fields consumed while enumerating one OPFS directory.
 *
 * This intentionally excludes file- and directory-specific methods because
 * `readDir()` only needs each child's name and discriminator.
 */
export interface OpfsDirectoryChildHandleType {
  /** Native File System API discriminator used while enumerating children. */
  readonly kind: "file" | "directory";
  /** Native direct-entry name. */
  readonly name: string;
}

/**
 * Directory handle operations required by the OPFS driver.
 *
 * The real browser `FileSystemDirectoryHandle` is structurally compatible with
 * this type. Enumeration intentionally requires only the child fields consumed
 * by `readDir()`, because TypeScript versions have represented `entries()` with
 * both `FileSystemHandle` and the narrower file/directory union. Generic factory
 * return types retain the caller's more specific root type on `nativeRoot`.
 */
export interface OpfsDirectoryHandle {
  /** Native File System API discriminator. */
  readonly kind: "directory";
  /** Native direct-entry name. */
  readonly name: string;
  /** Opens or creates one direct child file. */
  getFileHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsFileHandle>;
  /** Opens or creates one direct child directory. */
  getDirectoryHandle(name: string, options?: { readonly create?: boolean }): Promise<OpfsDirectoryHandle>;
  /** Removes one direct child using browser-native filesystem semantics. */
  removeEntry(name: string, options?: { readonly recursive?: boolean }): Promise<void>;
  /** Lazily iterates the direct-child fields used by directory reads. */
  entries(): AsyncIterable<readonly [string, OpfsDirectoryChildHandleType]>;
}

/**
 * Native OPFS file driver with the root retained for browser interop.
 *
 * `RootType` preserves the exact root shape supplied by the caller. A browser
 * consumer that passes its concrete `FileSystemDirectoryHandle` therefore
 * keeps any additional native methods on `nativeRoot`, while server-side
 * checkers only need the structural OPFS contract above.
 */
export interface OpfsDriver<RootType extends OpfsDirectoryHandle = OpfsDirectoryHandle> extends FileDriver {
  /** Native directory handle supplied when this driver was created. */
  readonly nativeRoot: RootType;
}
