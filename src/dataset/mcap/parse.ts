/**
 * Record walk for one MCAP open call.
 *
 * `Records` keeps the definitions, message columns, chunks, attachments and opaque records found so far. The open
 * call drives it section by section; this module owns the per-record rules.
 *
 * @module
 */
import { assertAtMost } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { McapChannelType, McapSchemaType } from "./types.ts";
import { safe, same } from "./work.ts";
import type { AttachmentType, ColumnsType, UnitType } from "./work.ts";
import type { Context } from "./field.ts";

/** The frame of one record: opcode, body start, body end and body length. */
export interface HeaderType {
  op: number;
  body: number;
  end: number;
  length: number;
}

/** A record this profile keeps by position only. */
export interface OpaqueType {
  opcode: number;
  offset: number;
  size: number;
}

/** Opcodes that must not appear inside a Chunk. */
const outside = [1, 2, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15];

/** The records found so far in one open call. */
export class Records {
  /** Schemas by ID, with the bytes after the known fields so a repeat can be compared exactly. */
  readonly schemas = new Map<number, McapSchemaType & { tail: Uint8Array }>();
  /** Channels by ID, with the bytes after the known fields. */
  readonly channels = new Map<number, McapChannelType & { tail: Uint8Array }>();
  /** Uncompressed chunk extents, in file order. */
  readonly chunks: UnitType[] = [];
  /** Attachments, in file order. */
  readonly attachments: AttachmentType[] = [];
  /** Message columns, 256 messages per column set. */
  readonly columns: ColumnsType[] = [];
  /** Records kept by position only. */
  readonly opaque: OpaqueType[] = [];
  /** Metadata records. */
  readonly meta: { name: string; values: Readonly<Record<string, string>> }[] = [];
  /** The number of indexed messages. */
  count = 0;
  readonly #context: Context;
  #visits = 0;

  constructor(context: Context) {
    this.#context = context;
  }

  /** Read and check the 9-byte frame of the record at `at`, which must end at or before `end`. */
  async header(at: number, end: number): Promise<HeaderType> {
    if (end - at < 9) throw invalid("Truncated MCAP record header.");
    assertAtMost(++this.#visits, this.#context.policy.records, "MCAP record visits");
    this.#context.opened.records++;
    const h = await this.#context.load(at, 9), length = safe(createView(h).getBigUint64(1, true));
    if (!h[0]) throw invalid("MCAP opcode zero is invalid.");
    if (length > end - at - 9) throw invalid("MCAP record exceeds enclosing extent.");
    return { op: h[0]!, body: at + 9, end: at + 9 + length, length };
  }

  /** Read a Schema (3) or Channel (4). Definitions may repeat, but an ID never changes meaning. */
  async definition(op: number, body: number, end: number): Promise<void> {
    const context = this.#context, c = context.field(body, end), id = await c.number(2);
    context.metadata(96);
    if (op === 3 && id === 0) return;
    if (op === 3) {
      const name = await c.string(), encoding = await c.string(), length = await c.number(4);
      assertAtMost(length, context.policy.schema, "MCAP schema bytes");
      const data = await c.bytes(length, true), tail = await c.tail();
      const old = this.schemas.get(id);
      if (old && (old.name !== name || old.encoding !== encoding || !same(old.data, data) || !same(old.tail, tail))) {
        throw invalid("Conflicting MCAP Schema definitions.");
      }
      if (!old) this.schemas.set(id, { id, name, encoding, data, tail });
      return;
    }
    const schemaId = await c.number(2);
    if (schemaId && !this.schemas.has(schemaId)) throw invalid("MCAP Channel precedes its Schema definition.");
    const topic = await c.string(),
      encoding = await c.string(),
      values = await c.map(),
      tail = await c.tail(),
      old = this.channels.get(id);
    if (
      old &&
      (old.schemaId !== schemaId || old.topic !== topic || old.encoding !== encoding || !same(old.tail, tail) ||
        Object.keys(old.metadata).length !== Object.keys(values).length ||
        Object.keys(values).some((k) => old.metadata[k] !== values[k]))
    ) throw invalid("Conflicting MCAP Channel definitions.");
    if (!old) this.channels.set(id, { id, schemaId, topic, encoding, metadata: values, tail });
  }

  /** Read one data-section record. `chunk` is the index of the enclosing Chunk, or -1 outside chunks. */
  async record(op: number, body: number, end: number, chunk = -1): Promise<void> {
    const context = this.#context;
    if (op === 3 || op === 4) return await this.definition(op, body, end);
    if (op === 5) {
      if (end - body < 22) throw invalid("Truncated MCAP Message.");
      this.#message(body + 22, end - body - 22, await context.load(body, 22), chunk);
      return;
    }
    if (op === 6) return await this.#chunk(body, end, chunk);
    if (op === 9) return await this.#attachment(body, end);
    if (op === 12) {
      const c = context.field(body, end);
      context.metadata(64);
      this.meta.push({ name: await c.string(), values: await c.map() });
      return;
    }
    if ([1, 2, 14, 15].includes(op)) throw invalid("MCAP structural record occurs in the wrong section.");
    context.metadata(32);
    this.opaque.push({ opcode: op, offset: body - 9, size: end - body + 9 });
  }

  /** Index one message into the column set. Column sets are allocated 256 rows at a time. */
  #message(offset: number, length: number, head: Uint8Array, chunk: number): void {
    const policy = this.#context.policy, count = this.count;
    assertAtMost(count + 1, policy.messages, "MCAP message count");
    const data = createView(head), channel = data.getUint16(0, true);
    if (!this.channels.has(channel)) throw invalid("MCAP message precedes its Channel definition.");
    if (count % 256 === 0) {
      const n = Math.min(256, policy.messages - count);
      this.#context.metadata(n * 44);
      this.columns.push({
        offset: new Float64Array(n),
        size: new Float64Array(n),
        channel: new Uint32Array(n),
        sequence: new Uint32Array(n),
        log: new BigUint64Array(n),
        publish: new BigUint64Array(n),
        chunk: new Int32Array(n),
      });
    }
    const col = this.columns[Math.floor(count / 256)]!, i = count % 256;
    col.offset[i] = offset;
    col.size[i] = length;
    col.channel[i] = channel;
    col.sequence[i] = data.getUint32(2, true);
    col.log[i] = data.getBigUint64(6, true);
    col.publish[i] = data.getBigUint64(14, true);
    col.chunk[i] = chunk;
    this.count++;
  }

  /** Read an uncompressed Chunk and walk the records inside it. Chunks do not nest. */
  async #chunk(body: number, end: number, chunk: number): Promise<void> {
    const context = this.#context;
    if (chunk >= 0) throw invalid("Nested MCAP Chunk.");
    const c = context.field(body, end);
    await c.bytes(16);
    const uncompressed = await c.number(8),
      crc = await c.number(4),
      compression = await c.string(),
      length = await c.number(8);
    if (compression !== "") throw unsupported("Compressed MCAP chunks are outside mcap0-uncompressed.");
    assertAtMost(length, context.policy.chunk, "MCAP uncompressed chunk extent");
    if (length !== uncompressed || length > end - c.position()) {
      throw invalid("MCAP uncompressed Chunk size mismatch.");
    }
    context.metadata(64);
    const id = this.chunks.length;
    this.chunks.push({ offset: c.position(), length, crc });
    let at = c.position();
    const stop = at + length;
    while (at < stop) {
      const h = await this.header(at, stop);
      if (outside.includes(h.op)) throw invalid("Record is not permitted inside an MCAP Chunk.");
      await this.record(h.op, h.body, h.end, id);
      at = h.end;
    }
  }

  /** Read an Attachment header and its CRC. The attachment body is not read here. */
  async #attachment(body: number, end: number): Promise<void> {
    const context = this.#context, c = context.field(body, end);
    const times = createView(await c.bytes(16)),
      name = await c.string(),
      mediaType = await c.string(),
      length = await c.number(8),
      offset = c.position();
    if (length > end - offset - 4) throw invalid("MCAP Attachment exceeds its record.");
    const crc = createView(await context.load(offset + length, 4)).getUint32(0, true);
    context.metadata(160);
    this.attachments.push({
      id: this.attachments.length,
      name,
      mediaType,
      logTime: times.getBigUint64(0, true),
      createTime: times.getBigUint64(8, true),
      size: length,
      offset,
      unit: { offset: body, length: offset + length - body, crc },
    });
  }
}
