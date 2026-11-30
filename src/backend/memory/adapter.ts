import type { Adapter } from "../../adapter/definition.ts";
import { createRecordAdapter } from "../../adapter/record.ts";
import { createMemoryDriver, type MemoryDriver } from "./driver.ts";

/**
 * Creates an adapter that keeps every file and directory in memory.
 *
 * Use it for tests, examples and short-lived scratch space: it needs no permission, no network and no cleanup, and it
 * behaves the same in browsers, workers, Deno, Bun and Node. Its listing order is deterministic, so a test
 * can compare listings exactly. Contents are lost when the adapter is disposed or garbage collected. The adapter owns
 * its driver and disposes it with itself.
 *
 * @example
 * ```ts
 * import { createFileSystem } from "@okikio/opfs";
 * import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";
 *
 * await using fs = createFileSystem(createMemoryAdapter());
 * const file = await fs.root.getFileHandle("notes.txt", { create: true });
 * const writable = await file.createWritable();
 * await writable.write("hello");
 * await writable.close();
 * ```
 */
export function createMemoryAdapter(): Adapter {
  return createRecordAdapter(createMemoryDriver(), { name: "memory", disposeDriver: true });
}

/**
 * Creates a memory driver for tests that need direct logical-record access.
 *
 * Prefer `createMemoryDriver()` from `@okikio/opfs/driver/memory` in new code.
 */
export { createMemoryDriver, type MemoryDriver };
