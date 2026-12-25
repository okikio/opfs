/**
 * Load the prebuilt native SQLite from npm, for a host that has only Node-API or only FFI.
 *
 * Install `@okikio/opfs-native` beside this package. It brings one package with the files for your platform: Linux
 * (glibc and musl), macOS and Windows, on x64 and arm64.
 *
 * ```ts ignore
 * import { getHostSqlite, openSqlite } from "@okikio/opfs/sqlite";
 * import { loadFfiSqlite, loadNodeSqlite } from "@okikio/opfs/sqlite/load";
 *
 * using database = await openSqlite("jobs.sqlite", [getHostSqlite, loadNodeSqlite, loadFfiSqlite]);
 * ```
 *
 * Both functions throw when the package is not installed, the platform has no prebuilt file, or the host cannot load
 * it. `openSqlite()` then moves on to your next engine. Importing this entry loads nothing. Deno needs a `node_modules`
 * folder and `--allow-ffi`. Node.js has FFI from version 26.1.
 *
 * @module
 */
import type { FfiHostType } from "../../../native/ffi.ts";
import { builtin, requireFromHere } from "../../../native/require.ts";
import { createFfiSqlite } from "./ffi.ts";
import { createNodeSqlite, type SqliteAddon, type SqliteNativeEngine } from "./node.ts";

/**
 * Loads SQLite as a Node-API addon.
 *
 * @param addon A package name, or the absolute path of your own `sqlite.node`.
 */
export function loadNodeSqlite(addon = "@okikio/opfs-native/sqlite"): SqliteNativeEngine {
  return createNodeSqlite(requireFromHere()(addon) as SqliteAddon);
}

/** The FFI of this host. Each runtime has a different one. */
function hostFfi(): FfiHostType {
  const { Deno: deno } = globalThis as unknown as { Deno?: Extract<FfiHostType, { deno: unknown }>["deno"] };
  if (deno?.dlopen) return { deno };
  const bun = builtin<Extract<FfiHostType, { bun: unknown }>["bun"]>("bun:ffi");
  if (bun) return { bun };
  const node = builtin<Extract<FfiHostType, { node: unknown }>["node"]>("node:ffi");
  if (node) return { node };
  throw new Error("This host has no FFI.");
}

/**
 * Loads SQLite as a native library through this host's FFI. Dispose the engine to unload it.
 *
 * @param library The absolute path of your own library. Default: the one in `@okikio/opfs-native`.
 */
export function loadFfiSqlite(library?: string): SqliteNativeEngine & Disposable {
  const host = hostFfi();
  const path = library ?? (requireFromHere()("@okikio/opfs-native/library") as { readonly sqlite: string }).sqlite;
  return createFfiSqlite(path, host);
}
