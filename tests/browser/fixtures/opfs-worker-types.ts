/// <reference lib="esnext" />
/// <reference lib="webworker" />
/// <reference lib="webworker.importscripts" />
/// <reference lib="webworker.iterable" />
/// <reference lib="webworker.asynciterable" />
import type { OpfsDirectoryHandleType, OpfsFileHandleType } from "../../../src/backend/opfs/driver.ts";

/** Fails compilation when `Actual` cannot be used where the worker OPFS driver expects `Expected`. */
type AssertAssignable<Expected, Actual extends Expected> = Actual;

/**
 * A worker-native file handle includes `createSyncAccessHandle()`, so this check
 * also proves that TypeScript's `FileSystemSyncAccessHandle` satisfies the
 * package's optional synchronous-file contract.
 */
export type NativeWorkerFileHandleCompatibility = AssertAssignable<OpfsFileHandleType, FileSystemFileHandle>;

/** Worker OPFS directory roots must satisfy the same portable directory contract as Window roots. */
export type NativeWorkerDirectoryHandleCompatibility = AssertAssignable<
  OpfsDirectoryHandleType,
  FileSystemDirectoryHandle
>;
