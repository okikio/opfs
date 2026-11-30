import type { InspectionType } from "../capability.ts";
import type { FileSystem } from "../filesystem/types.ts";
import type { MetricsType } from "../metrics.ts";
import type { PlanInputType, PlanType } from "../plan/mod.ts";
import { createKeyValueBridge } from "./kv.ts";

/**
 * What `getMeta()` returns: `mtime` and `atime` when the filesystem knows them, plus any other provider
 * metadata, in the shape unstorage expects.
 */
export interface UnstorageBridgeMetaType {
  /** Last access time when known. */
  readonly atime?: Date;
  /** Last modification time when known. */
  readonly mtime?: Date;
  /** Additional provider-specific metadata. */
  readonly [key: string]: string | number | boolean | object | Date | null | undefined;
}

/**
 * The options unstorage passes to each driver call. The bridge reads only `maxDepth`, in `getKeys`, and accepts
 * the rest so unstorage can pass them through.
 */
export interface UnstorageBridgeTransactionOptionsType {
  /** Optional traversal depth used by getKeys. */
  readonly maxDepth?: number;
  /** Additional unstorage/provider transaction options. */
  readonly [key: string]: unknown;
}

/** Driver contract compatible with unstorage's stable Driver surface used here. */
export interface UnstorageBridge {
  /** Returns the exact filesystem capabilities, limits, and partition policy behind this driver. */
  inspect(): InspectionType;
  /** Preflights one underlying filesystem operation without touching storage. */
  plan(input: PlanInputType): PlanType;
  /** Returns current filesystem metrics without exposing mutable counters. */
  getMetrics(): MetricsType;
  /** Stable driver identity reported to unstorage. */
  readonly name: string;
  /** Declares native interpretation of unstorage's `maxDepth` listing option. */
  readonly flags: { readonly maxDepth: true };
  /** Tests whether one exact unstorage key has a value. */
  hasItem(key: string, options: UnstorageBridgeTransactionOptionsType): Promise<boolean>;
  /** Reads one value as UTF-8 text. */
  getItem(key: string, options?: UnstorageBridgeTransactionOptionsType): Promise<string | null>;
  /** Replaces one value from UTF-8 text. */
  setItem(key: string, value: string, options: UnstorageBridgeTransactionOptionsType): Promise<void>;
  /** Reads one value without text decoding. */
  getItemRaw(key: string, options: UnstorageBridgeTransactionOptionsType): Promise<Uint8Array | null>;
  /** Replaces one value from raw byte-compatible input. */
  setItemRaw(
    key: string,
    value: string | Blob | ArrayBuffer | ArrayBufferView,
    options: UnstorageBridgeTransactionOptionsType,
  ): Promise<void>;
  /** Removes one exact value while preserving descendants. */
  removeItem(key: string, options: UnstorageBridgeTransactionOptionsType): Promise<void>;
  /** Returns filesystem-backed metadata for one exact value. */
  getMeta(key: string, options: UnstorageBridgeTransactionOptionsType): Promise<UnstorageBridgeMetaType | null>;
  /** Lists colon-delimited descendant keys below one base prefix. */
  getKeys(base?: string, options?: UnstorageBridgeTransactionOptionsType): Promise<string[]>;
  /** Removes descendants below one base prefix according to unstorage clear semantics. */
  clear(base?: string, options?: UnstorageBridgeTransactionOptionsType): Promise<void>;
  /** Releases filesystem ownership only when creation explicitly transferred it. */
  dispose(): Promise<void>;
}

/**
 * Options for {@link createUnstorageBridge}. Keys live under `root` (default `/.opfs-kv`). With
 * `disposeFileSystem`, unstorage's `dispose()` also closes the filesystem.
 */
export interface UnstorageBridgeOptionsType {
  /** Virtual directory that contains unstorage keys. Defaults to `/.opfs-kv`. */
  readonly root?: string;
  /** Closes the injected filesystem when unstorage disposes the driver. */
  readonly disposeFileSystem?: boolean;
}

/** Canonicalization belongs to unstorage, never the generic exact-key codec. */
function normalizeKey(key: string): string {
  return key.split("?")[0]!.replace(/[\\/]/g, ":").replace(/:+/g, ":").replace(/^:|:$/g, "");
}

/**
 * unstorage-compatible view over the generic filesystem key-value driver.
 *
 * The class owns only unstorage naming and `maxDepth` translation. Key
 * encoding, prefix collisions, filesystem ownership, and value persistence
 * remain in {@link KeyValueBridge}.
 */
class FileSystemStorage implements UnstorageBridge {
  /** Stable driver name reported to unstorage. */
  readonly name = "@okikio/opfs";
  /** Declares that this driver interprets unstorage's `maxDepth` option. */
  readonly flags = { maxDepth: true } as const;
  /** Generic KV projection that owns filesystem mapping and optional disposal. */
  readonly #driver: ReturnType<typeof createKeyValueBridge>;

  /** Creates one unstorage projection over the already-configured filesystem. */
  constructor(fileSystem: FileSystem, options: UnstorageBridgeOptionsType) {
    this.#driver = createKeyValueBridge(fileSystem, options);
  }

  /** Returns the effective capability and limit report of the backing filesystem. */
  inspect(): InspectionType {
    return this.#driver.inspect();
  }

  /** Uses the backing filesystem planner without duplicating storage policy in the unstorage layer. */
  plan(input: PlanInputType): PlanType {
    return this.#driver.plan(input);
  }

  /** Returns the backing filesystem's detached metrics snapshot. */
  getMetrics(): MetricsType {
    return this.#driver.getMetrics();
  }

  /** Tests one exact unstorage key. */
  async hasItem(key: string, _options: UnstorageBridgeTransactionOptionsType): Promise<boolean> {
    return await this.#driver.has(normalizeKey(key));
  }

  /** Reads one UTF-8 unstorage value or `null` when absent. */
  async getItem(key: string, _options?: UnstorageBridgeTransactionOptionsType): Promise<string | null> {
    return await this.#driver.get(normalizeKey(key));
  }

  /** Replaces one UTF-8 unstorage value. */
  async setItem(key: string, value: string, _options: UnstorageBridgeTransactionOptionsType): Promise<void> {
    await this.#driver.set(normalizeKey(key), value);
  }

  /** Reads one raw unstorage value without text transcoding. */
  async getItemRaw(key: string, _options: UnstorageBridgeTransactionOptionsType): Promise<Uint8Array | null> {
    return await this.#driver.getRaw(normalizeKey(key));
  }

  /** Replaces one raw unstorage value. */
  async setItemRaw(
    key: string,
    value: string | Blob | ArrayBuffer | ArrayBufferView,
    _options: UnstorageBridgeTransactionOptionsType,
  ): Promise<void> {
    await this.#driver.setRaw(normalizeKey(key), value);
  }

  /** Removes only the exact unstorage key. */
  async removeItem(key: string, _options: UnstorageBridgeTransactionOptionsType): Promise<void> {
    await this.#driver.remove(normalizeKey(key));
  }

  /** Projects filesystem modification time into unstorage metadata. */
  async getMeta(key: string, _options: UnstorageBridgeTransactionOptionsType): Promise<UnstorageBridgeMetaType | null> {
    const meta = await this.#driver.meta(normalizeKey(key));
    return meta === null || meta.modified === undefined ? null : { mtime: meta.modified };
  }

  /**
   * Lists keys with unstorage's trailing-colon descendant semantics.
   *
   * A base such as `foo:` excludes the exact `foo` value while retaining
   * descendants. The generic KV layer deliberately does not own that
   * unstorage-specific rule.
   */
  async getKeys(base = "", options: UnstorageBridgeTransactionOptionsType = {}): Promise<string[]> {
    const exactBase = normalizeKey(base);
    const excludesExactBase = base.endsWith(":") && exactBase.length > 0;
    const values = await this.#driver.keys(
      exactBase === "" ? undefined : exactBase,
      options.maxDepth === undefined ? undefined : { maxDepth: options.maxDepth },
    );
    return excludesExactBase ? values.filter((key) => key !== exactBase) : values;
  }

  /** Removes a key subtree while preserving the exact base for trailing-colon calls. */
  async clear(base = "", _options: UnstorageBridgeTransactionOptionsType = {}): Promise<void> {
    await this.#driver.clear(normalizeKey(base) === "" ? undefined : normalizeKey(base), {
      preserveExact: base.endsWith(":") && normalizeKey(base).length > 0,
    });
  }

  /** Releases optional filesystem ownership through the generic bridge. */
  async dispose(): Promise<void> {
    await this.#driver.dispose();
  }
}

/**
 * Creates an unstorage bridge backed by this package's filesystem facade.
 *
 * This is the reverse direction of `createUnstorageAdapter()`. The generic
 * key-value bridge owns the collision-safe filesystem mapping, while the
 * unstorage class translates method names and `maxDepth` behavior.
 */
export function createUnstorageBridge(
  fileSystem: FileSystem,
  options: UnstorageBridgeOptionsType = {},
): UnstorageBridge {
  const bridge = new FileSystemStorage(fileSystem, options);
  // Upstream unstorage invokes driver callbacks as standalone functions.
  // Binding keeps private state available through that public calling contract.
  return {
    name: bridge.name,
    flags: bridge.flags,
    inspect: bridge.inspect.bind(bridge),
    plan: bridge.plan.bind(bridge),
    getMetrics: bridge.getMetrics.bind(bridge),
    hasItem: bridge.hasItem.bind(bridge),
    getItem: bridge.getItem.bind(bridge),
    setItem: bridge.setItem.bind(bridge),
    getItemRaw: bridge.getItemRaw.bind(bridge),
    setItemRaw: bridge.setItemRaw.bind(bridge),
    removeItem: bridge.removeItem.bind(bridge),
    getMeta: bridge.getMeta.bind(bridge),
    getKeys: bridge.getKeys.bind(bridge),
    clear: bridge.clear.bind(bridge),
    dispose: bridge.dispose.bind(bridge),
  };
}
