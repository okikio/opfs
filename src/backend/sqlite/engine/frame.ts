/** The binary form of parameters and rows. `crates/sqlite/src/frame.rs` describes it and is the other side. @module */
import type { SqliteValueType } from "./database.ts";

/** The value tags of the protocol. */
const TAG = { null: 0, integer: 1, real: 2, text: 3, blob: 4 } as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** One tag with the bytes after it. Eight bytes hold every number of the protocol. */
function encodeNumber(tag: number, set: (view: DataView) => void, length = 8): Uint8Array {
  const bytes = new Uint8Array(1 + length);
  bytes[0] = tag;
  set(new DataView(bytes.buffer, 1));
  return bytes;
}

/** Encodes one parameter. A boolean becomes 0 or 1, because SQLite has no boolean. */
function encodeValue(value: SqliteValueType): Uint8Array[] {
  switch (typeof value) {
    case "undefined":
      return [new Uint8Array([TAG.null])];
    case "boolean":
    case "bigint":
      return [encodeNumber(TAG.integer, (view) => view.setBigInt64(0, BigInt(value), true))];
    case "number":
      return [
        Number.isSafeInteger(value)
          ? encodeNumber(TAG.integer, (view) => view.setBigInt64(0, BigInt(value), true))
          : encodeNumber(TAG.real, (view) => view.setFloat64(0, value, true)),
      ];
    case "string": {
      const text = encoder.encode(value);
      return [encodeNumber(TAG.text, (view) => view.setUint32(0, text.length, true), 4), text];
    }
    default:
      if (value === null) return [new Uint8Array([TAG.null])];
      if (value instanceof Uint8Array) {
        return [encodeNumber(TAG.blob, (view) => view.setUint32(0, value.length, true), 4), value];
      }
      throw new TypeError("SQLite accepts text, numbers, booleans, null and bytes.");
  }
}

/** Encodes the parameters of one statement. */
export function encodeParameters(values: readonly SqliteValueType[]): Uint8Array<ArrayBuffer> {
  const parts = values.flatMap((value) => {
    if (typeof value === "bigint" && BigInt.asIntN(64, value) !== value) {
      throw new RangeError("SQLite integers have 64 bits.");
    }
    return encodeValue(value);
  });
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

/** The answer of one statement. */
export interface ReplyType {
  /** How many rows the statement changed. */
  readonly changes: number;
  /** The rows, with a key for each column. */
  readonly rows: Record<string, SqliteValueType>[];
}

/** Decodes the reply of one statement. The reply can be borrowed memory: every returned value is a copy. */
export function decodeReply(bytes: Uint8Array): ReplyType {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  const readBytes = () => {
    const length = view.getUint32(offset, true);
    offset += 4 + length;
    return bytes.subarray(offset - length, offset);
  };
  const readValue = (): SqliteValueType => {
    const tag = view.getUint8(offset++);
    switch (tag) {
      case TAG.null:
        return null;
      case TAG.integer: {
        const value = view.getBigInt64(offset, true);
        offset += 8;
        const number = Number(value);
        // A rounded number would look right and be wrong, so refuse it, as node:sqlite does.
        if (!Number.isSafeInteger(number)) {
          throw new RangeError(
            `The integer ${value} is too large for a JavaScript number. Read it with CAST(... AS TEXT).`,
          );
        }
        return number;
      }
      case TAG.real: {
        const value = view.getFloat64(offset, true);
        offset += 8;
        return value;
      }
      case TAG.text:
        return decoder.decode(readBytes());
      case TAG.blob:
        return readBytes().slice();
      default:
        throw new TypeError(`Unknown SQLite value tag ${tag}.`);
    }
  };

  const changes = Number(view.getBigInt64(0, true));
  const count = view.getUint32(8, true);
  offset = 12;
  const names = Array.from({ length: count }, () => decoder.decode(readBytes()));
  const rows: ReplyType["rows"] = [];
  while (offset < bytes.length) {
    // `fromEntries` makes own properties, so a column named __proto__ is only a column.
    rows.push(Object.fromEntries(names.map((name) => [name, readValue()])));
  }
  return { changes, rows };
}
