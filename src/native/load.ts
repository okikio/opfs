/**
 * Load the fastest kernels that this host can run: the Node-API addon, then the Wasm module, then TypeScript.
 *
 * The other native entries never load anything; the caller builds the {@link Native} value. This entry is the
 * convenience path for a caller that wants the best available kernels without writing that choice:
 *
 * ```ts
 * import { loadNative } from "@okikio/opfs/native/load";
 *
 * using loaded = await loadNative();
 * console.log(loaded.native.backend); // "node", "wasm" or "pure"
 * console.log(loaded.skipped); // why each faster backend was not used
 * ```
 *
 * The order is fixed: `node`, then `wasm`, then `pure`.
 *
 * - **`node`** requires `@okikio/opfs-native`. That package selects the prebuilt addon for this platform through its
 *   `optionalDependencies`, so a package manager installs only the matching binary. Node.js, Bun and Deno (with a
 *   `node_modules` folder) can load it. A browser, a worker, a host without `require`, an uninstalled package, a
 *   platform without a prebuilt addon, or an addon with another protocol version moves on to `wasm`.
 * - **`wasm`** compiles the `wasm` option, or else reads `@okikio/opfs/native/opfs.wasm` from `node_modules`. In a
 *   browser or a JSR import there is no such file, so pass the module there, for example
 *   `wasm: await fetch(new URL("./opfs.wasm", import.meta.url))`. A module that cannot be read or compiled moves on
 *   to `pure`.
 * - **`pure`** is the TypeScript kernels. It always works.
 *
 * Each step that fails is recorded in `skipped`, so a deployment can see why it runs slower than expected. Leave a
 * backend out of `backends` to turn it off. The function never throws for a missing backend; it throws only when the
 * caller's `signal` aborts.
 *
 * Importing this module loads nothing. Each call loads again; keep the result and dispose it when done.
 *
 * @module
 */
import { pure } from "./mod.ts";
import { createNodeNative, type NodeAddon } from "./node.ts";
import type { Native, NativeBackendType } from "./types.ts";
import { createWasmNative, type WasmSourceType } from "./wasm.ts";

export type { Native, NativeBackendType } from "./types.ts";
export type { WasmSourceType } from "./wasm.ts";

/** A backend that {@link loadNative} can try before the TypeScript kernels. */
export type LoadBackendType = "node" | "wasm";

/** Options for {@link loadNative}. */
export interface LoadOptionsType {
  /** The backends to try, in the fixed order `node`, `wasm`. Default: both. An empty list gives the TypeScript kernels. */
  readonly backends?: readonly LoadBackendType[];
  /**
   * The module to `require` for the `node` backend: a package name or an absolute path to an `.node` file. Default
   * `@okikio/opfs-native`. Tests point this at a local build.
   */
  readonly addon?: string;
  /** The Wasm module for the `wasm` backend. Default: `@okikio/opfs/native/opfs.wasm` read from `node_modules`. */
  readonly wasm?: WasmSourceType;
  /** Stops loading. A load that already finished is disposed. */
  readonly signal?: AbortSignal;
}

/** Why a faster backend was not used. */
export interface SkippedType {
  /** The backend that was skipped. */
  readonly backend: LoadBackendType;
  /** `disabled` when `backends` left it out, `unavailable` when the host could not load it. */
  readonly kind: "disabled" | "unavailable";
  /** The error message or the reason, for logs. */
  readonly reason: string;
}

/** The result of {@link loadNative}. Dispose it to close the kernels' states. */
export interface LoadedType extends Disposable {
  /** The kernels to pass to readers as `native`. */
  readonly native: Native;
  /** Where the kernels run. The same as `native.backend`. */
  readonly backend: NativeBackendType;
  /** Each faster backend that was not used, in the order tried. */
  readonly skipped: readonly SkippedType[];
}

/** The small part of Node.js `process` this module reads. Bun and Deno supply the same function. */
interface ProcessType {
  getBuiltinModule?(name: string): unknown;
}

/** `process.getBuiltinModule()` without a `node:` import, so browsers can import this module. */
function builtin<Type>(name: string): Type | undefined {
  const host = (globalThis as { process?: ProcessType }).process;
  return host?.getBuiltinModule?.(name) as Type | undefined;
}

/** A `require` function with `resolve`, as `createRequire()` returns it. */
interface RequireType {
  (id: string): unknown;
  resolve(id: string): string;
}

/**
 * A `require` that resolves from the working folder. This module does not read `import.meta`: the npm build would
 * replace it with a polyfill that needs Node.js types, and a JSR module has an https: URL that `createRequire`
 * refuses. An application runs from the folder that holds its `node_modules`, so the working folder finds the same
 * packages.
 */
function requireFromHere(): RequireType {
  const module = builtin<{ createRequire(from: string): RequireType }>("module");
  const path = builtin<{ join(...parts: string[]): string }>("path");
  const cwd = builtin<{ cwd(): string }>("process")?.cwd();
  if (!module || !path || !cwd) throw new Error("This host has no require().");
  return module.createRequire(path.join(cwd, "noop.js"));
}

/** Loads the addon with `require`, which is the only way Node.js, Bun and Deno load a Node-API module. */
function loadAddon(name: string): NodeAddon {
  return requireFromHere()(name) as NodeAddon;
}

/**
 * Reads `opfs.wasm` from the installed package, `@okikio/opfs/native/opfs.wasm`. A host without `node_modules`, such as
 * a browser or a JSR import, has no file to read; pass `wasm` there.
 */
async function readWasm(): Promise<WasmSourceType> {
  const file = requireFromHere().resolve("@okikio/opfs/native/opfs.wasm");
  const fs = builtin<{ promises: { readFile(path: string): Promise<Uint8Array> } }>("fs");
  if (!fs) throw new Error("This host cannot read files.");
  return await fs.promises.readFile(file);
}

/** The message of any thrown value. */
function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Loads the fastest kernels that this host can run. See the module documentation for the order and the fallback
 * rules. Never throws for a missing backend; check `backend` and `skipped`.
 */
export async function loadNative(options: LoadOptionsType = {}): Promise<LoadedType> {
  const { backends = ["node", "wasm"], addon = "@okikio/opfs-native", signal } = options;
  signal?.throwIfAborted();
  const skipped: SkippedType[] = [];
  const done = (native: Native & Partial<Disposable>): LoadedType => ({
    native,
    backend: native.backend,
    skipped,
    [Symbol.dispose]: () => native[Symbol.dispose]?.(),
  });

  if (!backends.includes("node")) skipped.push({ backend: "node", kind: "disabled", reason: "Not in backends." });
  else {
    try {
      return done(createNodeNative(loadAddon(addon)));
    } catch (error) {
      skipped.push({ backend: "node", kind: "unavailable", reason: message(error) });
    }
  }

  if (!backends.includes("wasm")) skipped.push({ backend: "wasm", kind: "disabled", reason: "Not in backends." });
  else {
    try {
      const native = await createWasmNative(options.wasm ?? await readWasm());
      if (signal?.aborted) {
        native[Symbol.dispose]();
        signal.throwIfAborted();
      }
      return done(native);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      skipped.push({ backend: "wasm", kind: "unavailable", reason: message(error) });
    }
  }
  return done(pure);
}
