import { defineRecordDriver, type RecordBackend, type RecordDriver } from "../../driver/record.ts";
import { FileSystemError } from "../../error.ts";
import { RecordSchema, type RecordType } from "../../schema/mod.ts";

/**
 * Maximum canonical path length encoded in the exported RxDB primary/index schema.
 *
 * RxDB requires `maxLength` on indexed string fields. Keeping one constant makes
 * runtime validation and the exported collection schema agree exactly.
 */
const RXDB_PATH_MAX_LENGTH = 4096;

/**
 * The part of an RxDB document the driver uses: `toJSON()` without revision data, and `incrementalRemove()`,
 * which removes the latest revision safely under concurrent writes.
 */
export interface RxDbDocument {
  /** Returns document data without RxDB revision metadata. */
  toJSON(withRevisionAndAttachments?: false): unknown;
  /** Removes the latest revision safely when concurrent writes are possible. */
  incrementalRemove(): Promise<unknown>;
}

/** RxDB query result shape used by the driver. */
export interface RxDbQuery<T> {
  /** Executes the query against the collection's configured RxStorage. */
  exec(): Promise<T>;
}

/**
 * Structural subset of RxCollection used by this driver.
 *
 * RxDB collections sit above `RxStorage`, so the same driver works when the
 * database was created with memory, IndexedDB, OPFS, filesystem, SQLite,
 * DenoKV, MongoDB, or another compatible RxStorage implementation.
 */
export interface RxDbCollection {
  /** Finds one document by its primary `path`. */
  findOne(primary: string): RxDbQuery<RxDbDocument | null>;
  /** Finds records by the indexed `parent` field. */
  find(query: { readonly selector: { readonly parent: string } }): RxDbQuery<RxDbDocument[]>;
  /** Inserts or incrementally replaces one path record. */
  incrementalUpsert(record: RecordType): Promise<unknown>;
}

/** Public structural contract for the RxDB collection schema emitted by this package. */
export interface RxDbRecordJsonSchemaType {
  /** Schema title. */
  readonly title: string;
  /** Schema description. */
  readonly description: string;
  /** Schema version. RxDB uses it for migrations. */
  readonly version: number;
  /** Name of the primary key field. */
  readonly primaryKey: string;
  /** Always `"object"`. */
  readonly type: "object";
  /** JSON Schema of each field. */
  readonly properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Fields that each record must have. */
  readonly required: readonly string[];
  /** Alternative shapes of a record. */
  readonly oneOf: readonly Readonly<Record<string, unknown>>[];
  /** Fields that have an index. */
  readonly indexes: readonly string[];
}

/**
 * RxJSONSchema to use for the collection supplied to {@link createRxDbAdapter}.
 *
 * `path` is the primary key and `parent` is indexed because directory reads are
 * direct-parent queries. File bytes remain base64 strings to keep documents
 * structured-cloneable across every RxStorage transport.
 */
export const RxDbRecordJsonSchema: RxDbRecordJsonSchemaType = Object.freeze(
  {
    title: "OPFS filesystem record",
    description: "One canonical file or directory record used by the @okikio/opfs RxDB driver.",
    version: 0,
    primaryKey: "path",
    type: "object",
    properties: {
      version: {
        type: "number",
        description: "@okikio/opfs record format version. This is independent of the RxDB schema version.",
        minimum: 1,
        maximum: 1,
        multipleOf: 1,
      },
      path: {
        type: "string",
        description: "Canonical virtual filesystem path and RxDB primary key.",
        maxLength: RXDB_PATH_MAX_LENGTH,
      },
      parent: {
        type: "string",
        description: "Canonical direct-parent path used for directory listing queries.",
        maxLength: RXDB_PATH_MAX_LENGTH,
      },
      name: {
        type: "string",
        description: "Final file or directory name without parent path components.",
      },
      kind: {
        type: "string",
        description: "Filesystem entry discriminator.",
        enum: ["file", "directory"],
      },
      data: {
        type: "string",
        description: "Base64 file bytes. Required only when kind is file.",
      },
      size: {
        type: "number",
        description: "Decoded file byte length. Required only when kind is file.",
        minimum: 0,
        multipleOf: 1,
      },
      lastModified: {
        type: "number",
        description: "Last-modified Unix epoch milliseconds.",
        minimum: 0,
        multipleOf: 1,
      },
      mediaType: {
        type: "string",
        description: "File media type, or an empty string when unknown. Required only when kind is file.",
      },
    },
    required: ["version", "path", "parent", "name", "kind", "lastModified"],
    oneOf: [
      {
        properties: { kind: { enum: ["directory"] } },
        required: ["kind"],
      },
      {
        properties: { kind: { enum: ["file"] } },
        required: ["kind", "data", "size", "mediaType"],
      },
    ],
    indexes: ["parent"],
  } as const,
);

/** Rejects paths that the exported RxDB indexed-string schema cannot store. */
function assertRxDbPath(path: string): void {
  if (path.length <= RXDB_PATH_MAX_LENGTH) return;
  throw new FileSystemError(
    "invalid-path",
    "rxdb",
    path,
    `RxDB driver paths cannot exceed ${RXDB_PATH_MAX_LENGTH} characters.`,
  );
}

/**
 * Record-store projection over one RxDB collection.
 *
 * RxDB remains authority for revisions, conflicts, replication, and the
 * selected `RxStorage`. This class only maps the filesystem record identity to
 * collection queries and uses incremental document operations so it does not
 * bypass RxDB concurrency semantics.
 */
class RxDbBackend implements RecordBackend {
  /** Collection borrowed from the caller. */
  readonly #collection: RxDbCollection;

  /** Binds one prepared collection that uses {@link RxDbRecordJsonSchema}. */
  constructor(collection: RxDbCollection) {
    this.#collection = collection;
  }

  /** Reads one primary-key document and validates its filesystem shape. */
  async get(path: Parameters<RecordBackend["get"]>[0]) {
    assertRxDbPath(path);
    const document = await this.#collection.findOne(path).exec();
    return document === null ? null : RecordSchema.parse(document.toJSON());
  }

  /** Incrementally inserts or replaces one path record. */
  async set(record: RecordType): Promise<void> {
    assertRxDbPath(record.path);
    assertRxDbPath(record.parent);
    await this.#collection.incrementalUpsert(record);
  }

  /** Removes the latest revision of one path when it exists. */
  async delete(path: Parameters<RecordBackend["delete"]>[0]): Promise<void> {
    assertRxDbPath(path);
    const document = await this.#collection.findOne(path).exec();
    if (document !== null) await document.incrementalRemove();
  }

  /** Queries the indexed parent field and yields validated direct children. */
  async *list(parent: Parameters<RecordBackend["list"]>[0]) {
    assertRxDbPath(parent);
    const documents = await this.#collection.find({ selector: { parent } }).exec();
    for (const document of documents) yield RecordSchema.parse(document.toJSON());
  }
}

/** Creates an independently useful record driver over one RxDB collection. */
export function createRxDbDriver(collection: RxDbCollection): RecordDriver {
  return defineRecordDriver(new RxDbBackend(collection), {
    name: "rxdb",
    ownership: "borrowed",
    capabilities: { replacement: "atomic", transactions: false, binary: false },
    requirements: [{ code: "rxdb-collection", state: "available" }],
    limits: [{
      code: "path-length",
      kind: "policy",
      source: "implementation",
      unit: "count",
      value: RXDB_PATH_MAX_LENGTH,
      detail: "RxDB indexed path fields require a maximum string length.",
    }],
    optimizations: [],
  });
}
