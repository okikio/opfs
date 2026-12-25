/** The part of the engine that the Wasm module and the script share. Both have the same exports. @module */
import {
  checkMemoryPath,
  createConnection,
  type SqliteEngine,
  type SqliteEngineConnection,
  SqliteError,
  type SqliteOpenOptionsType,
} from "./database.ts";

/** The protocol version of `crates/sqlite` that this adapter speaks. */
export const SQLITE_ABI_VERSION = 1;

/** The exports of `sqlite.wasm`, protocol version 1. */
export interface ExportsType {
  /** The memory that holds every database of this engine. */
  readonly memory: { readonly buffer: ArrayBuffer };
  /** The protocol version. */
  opfs_sqlite_abi_version(): number;
  /** Sets the clock. Returns 1 when the module needs new random bytes. */
  opfs_sqlite_now(milliseconds: number): number;
  /** Gives random bytes. */
  opfs_sqlite_seed(pointer: number, length: number): void;
  /** Lends bytes of the module's memory. */
  opfs_sqlite_alloc(length: number): number;
  /** Takes the bytes back. */
  opfs_sqlite_free(pointer: number, length: number): void;
  /** Opens a connection and returns its handle, or 0. */
  opfs_sqlite_open(path: number, length: number, readOnly: number): number;
  /** Runs one statement and returns a SQLite result code. */
  opfs_sqlite_run(handle: number, sql: number, length: number, parameters: number, size: number): number;
  /** Puts the database file in the reply. */
  opfs_sqlite_save(handle: number): number;
  /** Replaces the database. */
  opfs_sqlite_restore(handle: number, bytes: number, length: number): number;
  /** The length of the reply. */
  opfs_sqlite_length(handle: number): number;
  /** The address of the reply. */
  opfs_sqlite_reply(handle: number): number;
  /** Closes the connection. */
  opfs_sqlite_close(handle: number): number;
}

/** An engine that keeps its databases in memory. */
export interface SqliteMemoryEngine extends SqliteEngine {
  /** Where the engine runs. */
  readonly backend: "wasm" | "script";
  /** Opens `:memory:`. Any other path is refused. */
  open(path?: string, options?: SqliteOpenOptionsType): SqliteEngineConnection;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Wraps started SQLite. The Wasm module and the script have the same exports. */
export function createMemoryEngine(backend: "wasm" | "script", exports: ExportsType): SqliteMemoryEngine {
  /** The module's memory. It moves when it grows, so make a new view for each use. */
  const view = (pointer: number, length: number) => new Uint8Array(exports.memory.buffer, pointer, length);
  const version = exports.opfs_sqlite_abi_version();
  if (version !== SQLITE_ABI_VERSION) {
    throw new TypeError(`sqlite.wasm speaks protocol ${version}; this adapter needs ${SQLITE_ABI_VERSION}.`);
  }

  /** Lends `inputs` to the module while `action` runs. */
  const lend = <Value>(inputs: readonly Uint8Array[], action: (...pointers: number[]) => Value): Value => {
    const pointers: number[] = [];
    try {
      for (const input of inputs) {
        const pointer = input.length === 0 ? 0 : exports.opfs_sqlite_alloc(input.length);
        if (pointer === 0 && input.length > 0) throw new RangeError("SQLite is out of memory.");
        pointers.push(pointer);
        if (input.length > 0) view(pointer, input.length).set(input);
      }
      return action(...pointers);
    } finally {
      pointers.forEach((pointer, index) => exports.opfs_sqlite_free(pointer, inputs[index]!.length));
    }
  };
  /** The reply of the last call. It is a view into the module's memory. */
  const reply = (handle: number) => view(exports.opfs_sqlite_reply(handle), exports.opfs_sqlite_length(handle));
  const check = (handle: number, code: number) => {
    if (code !== 0) throw new SqliteError(code, decoder.decode(reply(handle)) || "SQLite refused the call.");
  };

  /** Gives the module the time, and random bytes when it has used them. SQLite takes them only one time. */
  const tick = () => {
    if (exports.opfs_sqlite_now(Date.now()) === 0) return;
    const seed = crypto.getRandomValues(new Uint8Array(64));
    lend([seed], (pointer) => exports.opfs_sqlite_seed(pointer!, seed.length));
  };

  return {
    backend,
    files: false,
    open(path = ":memory:", options = {}) {
      checkMemoryPath(path);
      tick();
      const name = encoder.encode(path);
      const handle = lend(
        [name],
        (pointer) => exports.opfs_sqlite_open(pointer!, name.length, options.readOnly ? 1 : 0),
      );
      if (handle === 0) throw new SqliteError(14, decoder.decode(reply(0)));
      return createConnection({
        run(sql, parameters, read) {
          tick();
          const text = encoder.encode(sql);
          return lend([text, parameters], (sqlPointer, parameterPointer) => {
            check(
              handle,
              exports.opfs_sqlite_run(handle, sqlPointer!, text.length, parameterPointer!, parameters.length),
            );
            return read(reply(handle));
          });
        },
        save() {
          check(handle, exports.opfs_sqlite_save(handle));
          return reply(handle).slice();
        },
        restore(bytes) {
          lend([bytes], (pointer) => check(handle, exports.opfs_sqlite_restore(handle, pointer!, bytes.length)));
        },
        close: () => void exports.opfs_sqlite_close(handle),
      });
    },
  };
}
