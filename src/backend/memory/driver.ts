import type { PathType } from "../../path.ts";
import type { RecordType } from "../../schema/mod.ts";
import { defineRecordDriver, type RecordBackend, type RecordDriver } from "../../driver/record.ts";

/** In-memory record driver with test-friendly inspection helpers. */
export interface MemoryDriver extends RecordDriver {
  /** Removes every stored record. */
  clear(): void;
  /** Number of stored files and directories, excluding the implicit root. */
  readonly size: number;
}

/** Deterministic process-local record backend. */
class MemoryBackend implements RecordBackend {
  readonly capabilities = {
    replacement: "atomic",
    binary: false,
    transactions: false,
  } as const;
  readonly #records = new Map<string, RecordType>();

  get size(): number {
    return this.#records.size;
  }

  clear(): void {
    this.#records.clear();
  }

  async get(path: PathType): Promise<RecordType | null> {
    const record = this.#records.get(path);
    return record === undefined ? null : structuredClone(record);
  }

  async set(record: RecordType): Promise<void> {
    this.#records.set(record.path, structuredClone(record));
  }

  async delete(path: PathType): Promise<void> {
    this.#records.delete(path);
  }

  async *list(parent: PathType): AsyncIterableIterator<RecordType> {
    for (const record of this.#records.values()) {
      if (record.parent === parent) yield structuredClone(record);
    }
  }
}

/**
 * Create a record driver that keeps every entry in memory. Records are cloned on the way in and out, so callers
 * cannot change stored data by accident. Replacement is atomic. Use it for tests and short-lived data; nothing
 * survives the process.
 */
export function createMemoryDriver(): MemoryDriver {
  const backend = new MemoryBackend();
  return {
    ...defineRecordDriver(backend, {
      name: "memory",
      ownership: "owned",
      requirements: [],
      limits: [],
      optimizations: [],
      capabilities: { replacement: "atomic" },
    }),
    get size() {
      return backend.size;
    },
    clear: () => backend.clear(),
  };
}
