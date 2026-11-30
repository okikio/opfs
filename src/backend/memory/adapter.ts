import type { Adapter } from "../../adapter/definition.ts";
import { createRecordAdapter } from "../../adapter/record.ts";
import { createMemoryDriver, type MemoryDriver } from "./driver.ts";

/** Creates the OPFS primitive translation over a deterministic memory driver. */
export function createMemoryAdapter(): Adapter {
  return createRecordAdapter(createMemoryDriver(), { name: "memory", disposeDriver: true });
}

/**
 * Creates a memory driver for tests that need direct logical-record access.
 *
 * Prefer `createMemoryDriver()` from `@okikio/opfs/driver/memory` in new code.
 */
export { createMemoryDriver, type MemoryDriver };
