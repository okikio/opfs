/**
 * SQLite in a native library, through `Deno.dlopen`, `bun:ffi` or `node:ffi`.
 *
 * This module never imports a host FFI module. The caller passes the library path and the host's FFI handle:
 *
 * ```ts ignore
 * import { createFfiSqlite } from "@okikio/opfs/sqlite/ffi";
 *
 * using engine = createFfiSqlite("./libopfs_sqlite.so", { deno: Deno }); // deno run --allow-ffi
 * // createFfiSqlite(path, { bun: await import("bun:ffi") });
 * // createFfiSqlite(path, { node: process.getBuiltinModule("node:ffi") });
 * ```
 *
 * FFI is experimental in Bun and Node.js. Native code has the full access of the process, outside any permission
 * sandbox. `loadFfiSqlite()` in `@okikio/opfs/sqlite/load` finds the prebuilt library in `@okikio/opfs-native`.
 *
 * @module
 */
import type { FfiHostType } from "../../../native/ffi.ts";
import { createConnection, SqliteError } from "./database.ts";
import type { SqliteNativeEngine } from "./node.ts";
import { SQLITE_ABI_VERSION } from "./memory.ts";

/** The functions of the library. A length can come back as a bigint. */
interface SymbolsType {
  opfs_sqlite_abi_version(): number;
  opfs_sqlite_open(path: Uint8Array, length: number, readOnly: number): number;
  opfs_sqlite_run(handle: number, sql: Uint8Array, length: number, parameters: Uint8Array, size: number): number;
  opfs_sqlite_save(handle: number): number;
  opfs_sqlite_restore(handle: number, bytes: Uint8Array, length: number): number;
  opfs_sqlite_length(handle: number): number | bigint;
  opfs_sqlite_read(handle: number, output: Uint8Array, length: number): number;
  opfs_sqlite_close(handle: number): number;
}

/** An engine in a loaded library. Close its connections first, and then dispose it. */
export interface SqliteFfiEngine extends SqliteNativeEngine, Disposable {
  /** Where the engine runs. */
  readonly backend: "ffi";
}

/** Some hosts refuse an empty buffer as a pointer, so lend one byte. The length still says zero. */
const none = new Uint8Array(1);
const lend = (bytes: Uint8Array) => bytes.length === 0 ? none : bytes;

/** The functions in one host's notation: parameter types, and then the result type. */
function definitions(
  types: { readonly pointer: unknown; readonly size: unknown; readonly u32: unknown; readonly i32: unknown },
  shape: (parameters: unknown[], result: unknown) => unknown,
): Record<keyof SymbolsType, unknown> {
  const { pointer, size, u32, i32 } = types;
  return {
    opfs_sqlite_abi_version: shape([], u32),
    opfs_sqlite_open: shape([pointer, size, u32], u32),
    opfs_sqlite_run: shape([u32, pointer, size, pointer, size], i32),
    opfs_sqlite_save: shape([u32], i32),
    opfs_sqlite_restore: shape([u32, pointer, size], i32),
    opfs_sqlite_length: shape([u32], size),
    opfs_sqlite_read: shape([u32, pointer, size], i32),
    opfs_sqlite_close: shape([u32], i32),
  };
}

/** Loads the library with the host's FFI. */
function load(path: string, host: FfiHostType): { readonly symbols: SymbolsType; close(): void } {
  if ("deno" in host) {
    const library = host.deno.dlopen(
      path,
      definitions({ pointer: "buffer", size: "usize", u32: "u32", i32: "i32" }, (parameters, result) => ({
        parameters,
        result,
      })),
    );
    return { symbols: library.symbols as unknown as SymbolsType, close: () => library.close() };
  }
  if ("bun" in host) {
    const { FFIType } = host.bun;
    const library = host.bun.dlopen(
      path,
      definitions(
        { pointer: FFIType.ptr, size: FFIType.u64, u32: FFIType.u32, i32: FFIType.i32 },
        (args, returns) => ({ args, returns }),
      ),
    );
    return { symbols: library.symbols as unknown as SymbolsType, close: () => library.close() };
  }
  const library = host.node.dlopen(
    path,
    definitions({ pointer: "buffer", size: "uint64", u32: "uint32", i32: "int32" }, (parameters, result) => ({
      arguments: parameters,
      return: result,
    })),
  );
  return { symbols: library.functions as unknown as SymbolsType, close: () => library.lib.close() };
}

/** Opens the library at `path` with the host's FFI. Throws when its protocol version differs. */
export function createFfiSqlite(path: string, host: FfiHostType): SqliteFfiEngine {
  const { symbols, close } = load(path, host);
  const version = symbols.opfs_sqlite_abi_version();
  if (version !== SQLITE_ABI_VERSION) {
    close();
    throw new TypeError(`The library speaks protocol ${version}; this adapter needs ${SQLITE_ABI_VERSION}.`);
  }
  let loaded = true;
  const encoder = new TextEncoder();

  /** Copies the reply of the last call. */
  const reply = (handle: number) => {
    const bytes = new Uint8Array(Number(symbols.opfs_sqlite_length(handle)));
    if (bytes.length > 0) symbols.opfs_sqlite_read(handle, bytes, bytes.length);
    return bytes;
  };
  const check = (handle: number, code: number) => {
    if (code !== 0) {
      throw new SqliteError(code, new TextDecoder().decode(reply(handle)) || "SQLite refused the call.");
    }
  };
  /** A call into an unloaded library would end the process, so refuse it first. */
  const live = () => {
    if (!loaded) throw new SqliteError(21, "The SQLite library was unloaded.");
  };

  return {
    backend: "ffi",
    files: true,
    open(path, options = {}) {
      live();
      const name = encoder.encode(path);
      const handle = symbols.opfs_sqlite_open(lend(name), name.length, options.readOnly ? 1 : 0);
      if (handle === 0) throw new SqliteError(14, new TextDecoder().decode(reply(0)));
      return createConnection({
        run(sql, parameters, read) {
          live();
          const text = encoder.encode(sql);
          check(
            handle,
            symbols.opfs_sqlite_run(handle, lend(text), text.length, lend(parameters), parameters.length),
          );
          return read(reply(handle));
        },
        save() {
          live();
          check(handle, symbols.opfs_sqlite_save(handle));
          return reply(handle);
        },
        restore(bytes) {
          live();
          check(handle, symbols.opfs_sqlite_restore(handle, lend(bytes), bytes.length));
        },
        close() {
          if (loaded) symbols.opfs_sqlite_close(handle);
        },
      });
    },
    [Symbol.dispose]() {
      if (!loaded) return;
      loaded = false;
      close();
    },
  };
}
