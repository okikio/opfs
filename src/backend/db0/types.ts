/** The data and contract types of `driver.ts`, which re-exports the public ones. @module */
import type { Db0DialectType } from "../../schema/mod.ts";

/** Primitive parameter values accepted by db0 prepared statements. */
export type Db0PrimitiveType = string | number | boolean | undefined | null;

/**
 * The part of a db0 prepared statement the driver uses: `all`, `get` and `run`. A test double needs only
 * these.
 */
export interface Db0Statement {
  /** Executes a query and returns every row. */
  all(...params: Db0PrimitiveType[]): Promise<unknown[]>;
  /** Executes a query and returns the first row. */
  get(...params: Db0PrimitiveType[]): Promise<unknown>;
  /** Executes a mutation. */
  run(...params: Db0PrimitiveType[]): Promise<{ readonly success: boolean }>;
}

/**
 * Structural subset of db0's public `Database` API.
 *
 * The current db0 contract exposes the SQL dialect independently of the
 * connector. That lets this driver support Bun SQLite, Node SQLite, D1,
 * LibSQL, PGlite, PostgreSQL/Hyperdrive, MySQL/Hyperdrive, PlanetScale, and the
 * other current connectors through four dialect implementations.
 */
export interface Db0Database {
  /** SQL dialect selected by the active connector. */
  readonly dialect: Db0DialectType;
  /** Compiles one SQL string into a reusable statement. */
  prepare(sql: string): Db0Statement;
  /** Releases the database when ownership is explicitly transferred. */
  dispose?(): Promise<void>;
}

/**
 * Options for the db0 record driver. The driver stores entries in `table` (default `opfs_entries`; the name must
 * pass {@link SqlIdentifierSchema}) and creates it unless `initialize` is false. With `disposeDatabase`, closing the
 * driver also closes the database.
 */
export interface Db0DriverOptionsType {
  /** Driver-owned table. Defaults to `opfs_entries`. */
  readonly table?: string;
  /** Creates the table before returning the driver. Defaults to true. */
  readonly initialize?: boolean;
  /** Disposes the injected db0 Database when the driver closes. */
  readonly disposeDatabase?: boolean;
}

/** Database row shape after db0 driver decoding and before record validation. */
export interface Db0RowType {
  /** Canonical virtual path returned by the connector. */
  readonly path: string;
  /** Canonical direct-parent path stored in the SQL row. */
  readonly parent_path: string;
  /** Final file or directory name. */
  readonly name: string;
  /** Persisted entry discriminator before schema validation. */
  readonly kind: string;
  /** Base64 file payload, or null for directories. */
  readonly data: string | null;
  /** File byte length in the connector's integer representation. */
  readonly size: number | string | bigint;
  /** Unix epoch milliseconds in the connector's integer representation. */
  readonly last_modified: number | string | bigint;
  /** File media type, or null for directories. */
  readonly media_type: string | null;
}
