/** Inspect bounded, uncompressed MCAP major-0 recordings over an explicit borrowed source. @module */
import { resolveLimit } from "../../integer.ts";
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { McapChannelType, McapFile, McapOpenOptionsType, McapSchemaType } from "./types.ts";
import { Recording } from "./file.ts";
import { authority, charge, check, fetch, fresh, safe, same } from "./work.ts";
import type { AttachmentType, ColumnsType, SourceStateType, UnitType } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Index physical records without loading message bodies or trusting optional indexes. The source stays borrowed. */
export async function openMcap(input: ByteSource, inputOptions: McapOpenOptionsType): Promise<McapFile> {
  const options = { ...inputOptions };
  if (options.profile !== "mcap0-uncompressed") throw new TypeError("Select mcap0-uncompressed explicitly.");
  const { size, identity, stability } = input, read = input.read.bind(input);
  assertInteger(size, "MCAP source size");
  if (identity !== undefined && (typeof identity !== "string" || !identity.length)) {
    throw new TypeError("MCAP source identity must be nonempty.");
  }
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown MCAP source stability.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported("MCAP range composition requires stable source evidence or allowUnverifiedSource.");
  }
  const policy = {
    messages: resolveLimit(options.maxMessages, 100000, 1000000, "MCAP messages"),
    records: resolveLimit(options.maxRecords, 1000000, 4000000, "MCAP records"),
    metadata: resolveLimit(options.maxMetadataBytes, 8 << 20, 64 << 20, "MCAP metadata"),
    schema: resolveLimit(options.maxSchemaBytes, 1 << 20, 8 << 20, "MCAP schema"),
    string: resolveLimit(options.maxStringBytes, 64 << 10, 1 << 20, "MCAP string"),
    map: resolveLimit(options.maxMapEntries, 4096, 65536, "MCAP map entries"),
    chunk: resolveLimit(options.maxChunkBytes, 64 << 20, 256 << 20, "MCAP chunk"),
    verify: resolveLimit(options.maxVerifyBytes, 64 << 20, 256 << 20, "MCAP verification"),
    read: resolveLimit(options.maxReadBytes, 8 << 20, 64 << 20, "MCAP returned interval"),
  };
  const opening = authority(options), opened = fresh();
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const metadata = (n: number) => {
    assertInteger(n, "MCAP metadata");
    assertAtMost(n, policy.metadata - opened.metadataBytes, "MCAP retained metadata");
    opened.metadataBytes += n;
  };
  const source: SourceStateType = { size, read, verify: policy.verify };
  /** Reads an extent for the open call and charges the open call's owners. */
  const load = (offset: number, length: number) => fetch(source, opening, opened, offset, length);
  /** A field cursor never treats a length prefix as permission to allocate unbounded metadata. */
  function cursor(offset: number, end: number) {
    let at = offset;
    async function bytes(n: number, retain = false): Promise<Uint8Array> {
      assertInteger(n, "MCAP field length");
      if (n > end - at) throw invalid("MCAP field exceeds record.");
      if (retain) metadata(n);
      const result = await load(at, n);
      at += n;
      return result;
    }
    async function number(n: 2 | 4 | 8): Promise<number> {
      const b = await bytes(n);
      return n === 8
        ? safe(createView(b).getBigUint64(0, true))
        : n === 4
        ? createView(b).getUint32(0, true)
        : createView(b).getUint16(0, true);
    }
    async function string(): Promise<string> {
      const n = await number(4);
      assertAtMost(n, policy.string, "MCAP UTF8 field");
      metadata(n);
      const b = await bytes(n, true);
      try {
        return text.decode(b);
      } catch {
        throw invalid("MCAP field is not valid UTF8.");
      }
    }
    async function map(): Promise<Readonly<Record<string, string>>> {
      const n = await number(4);
      if (n > end - at) throw invalid("MCAP map exceeds record.");
      const stop = at + n;
      const nested = cursor(at, stop);
      const result: Record<string, string> = Object.create(null);
      let count = 0;
      while (nested.position() < stop) {
        assertAtMost(++count, policy.map, "MCAP map entries");
        const key = await nested.string(), value = await nested.string();
        if (Object.hasOwn(result, key)) throw unsupported("MCAP duplicate map keys are ambiguous in this profile.");
        metadata(32);
        result[key] = value;
      }
      at = stop;
      return Object.freeze(result);
    }
    return {
      bytes,
      number,
      string,
      map,
      position: () => at,
      async tail() {
        return await bytes(end - at, true);
      },
    };
  }
  const schemas = new Map<number, McapSchemaType & { tail: Uint8Array }>(),
    channels = new Map<number, McapChannelType & { tail: Uint8Array }>();
  const chunks: UnitType[] = [],
    attachments: AttachmentType[] = [],
    columns: ColumnsType[] = [],
    opaque: { opcode: number; offset: number; size: number }[] = [],
    meta: { name: string; values: Readonly<Record<string, string>> }[] = [];
  let count = 0, recordCount = 0, library = "", profile = "", dataEnd = -1, dataCrc = 0;
  function addMessage(offset: number, length: number, head: Uint8Array, chunk: number): void {
    assertAtMost(count + 1, policy.messages, "MCAP message count");
    const data = createView(head), channel = data.getUint16(0, true);
    if (!channels.has(channel)) throw invalid("MCAP message precedes its Channel definition.");
    if (count % 256 === 0) {
      const n = Math.min(256, policy.messages - count);
      metadata(n * 44);
      columns.push({
        offset: new Float64Array(n),
        size: new Float64Array(n),
        channel: new Uint32Array(n),
        sequence: new Uint32Array(n),
        log: new BigUint64Array(n),
        publish: new BigUint64Array(n),
        chunk: new Int32Array(n),
      });
    }
    const col = columns[Math.floor(count / 256)]!, i = count % 256;
    col.offset[i] = offset;
    col.size[i] = length;
    col.channel[i] = channel;
    col.sequence[i] = data.getUint32(2, true);
    col.log[i] = data.getBigUint64(6, true);
    col.publish[i] = data.getBigUint64(14, true);
    col.chunk[i] = chunk;
    count++;
  }
  async function header(at: number, end: number): Promise<{ op: number; body: number; end: number; length: number }> {
    if (end - at < 9) throw invalid("Truncated MCAP record header.");
    assertAtMost(++recordCount, policy.records, "MCAP record visits");
    opened.records++;
    const h = await load(at, 9), length = safe(createView(h).getBigUint64(1, true));
    if (!h[0]) throw invalid("MCAP opcode zero is invalid.");
    if (length > end - at - 9) throw invalid("MCAP record exceeds enclosing extent.");
    return { op: h[0]!, body: at + 9, end: at + 9 + length, length };
  }
  /** Definitions may repeat, but an ID never changes meaning after a message uses it. */
  async function definition(op: number, body: number, end: number): Promise<void> {
    const c = cursor(body, end), id = await c.number(2);
    metadata(96);
    if (op === 3 && id === 0) return;
    if (op === 3) {
      const name = await c.string(), encoding = await c.string(), length = await c.number(4);
      assertAtMost(length, policy.schema, "MCAP schema bytes");
      const data = await c.bytes(length, true), tail = await c.tail();
      const old = schemas.get(id);
      if (old && (old.name !== name || old.encoding !== encoding || !same(old.data, data) || !same(old.tail, tail))) {
        throw invalid("Conflicting MCAP Schema definitions.");
      }
      if (!old) schemas.set(id, { id, name, encoding, data, tail });
    } else {
      const schemaId = await c.number(2);
      if (schemaId && !schemas.has(schemaId)) throw invalid("MCAP Channel precedes its Schema definition.");
      const topic = await c.string(),
        encoding = await c.string(),
        values = await c.map(),
        tail = await c.tail(),
        old = channels.get(id);
      if (
        old &&
        (old.schemaId !== schemaId || old.topic !== topic || old.encoding !== encoding || !same(old.tail, tail) ||
          Object.keys(old.metadata).length !== Object.keys(values).length || Object.keys(values).some((k) =>
            old.metadata[k] !== values[k]
          ))
      ) throw invalid("Conflicting MCAP Channel definitions.");
      if (!old) channels.set(id, { id, schemaId, topic, encoding, metadata: values, tail });
    }
  }
  async function record(op: number, body: number, end: number, chunk = -1): Promise<void> {
    if (op === 3 || op === 4) {
      await definition(op, body, end);
      return;
    }
    if (op === 5) {
      if (end - body < 22) throw invalid("Truncated MCAP Message.");
      addMessage(body + 22, end - body - 22, await load(body, 22), chunk);
      return;
    }
    if (op === 6) {
      if (chunk >= 0) throw invalid("Nested MCAP Chunk.");
      const c = cursor(body, end);
      await c.bytes(16);
      const uncompressed = await c.number(8),
        crc = await c.number(4),
        compression = await c.string(),
        length = await c.number(8);
      if (compression !== "") throw unsupported("Compressed MCAP chunks are outside mcap0-uncompressed.");
      assertAtMost(length, policy.chunk, "MCAP uncompressed chunk extent");
      if (length !== uncompressed || length > end - c.position()) {
        throw invalid("MCAP uncompressed Chunk size mismatch.");
      }
      metadata(64);
      const id = chunks.length;
      chunks.push({ offset: c.position(), length, crc });
      let at = c.position();
      const stop = at + length;
      while (at < stop) {
        const h = await header(at, stop);
        if ([1, 2, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15].includes(h.op)) {
          throw invalid("Record is not permitted inside an MCAP Chunk.");
        }
        await record(h.op, h.body, h.end, id);
        at = h.end;
      }
      return;
    }
    if (op === 9) {
      const c = cursor(body, end);
      const times = createView(await c.bytes(16)),
        name = await c.string(),
        mediaType = await c.string(),
        length = await c.number(8),
        offset = c.position();
      if (length > end - offset - 4) throw invalid("MCAP Attachment exceeds its record.");
      const crc = createView(await load(offset + length, 4)).getUint32(0, true);
      metadata(160);
      attachments.push({
        id: attachments.length,
        name,
        mediaType,
        logTime: times.getBigUint64(0, true),
        createTime: times.getBigUint64(8, true),
        size: length,
        offset,
        unit: { offset: body, length: offset + length - body, crc },
      });
      return;
    }
    if (op === 12) {
      const c = cursor(body, end);
      metadata(64);
      meta.push({ name: await c.string(), values: await c.map() });
      return;
    }
    if ([1, 2, 14, 15].includes(op)) throw invalid("MCAP structural record occurs in the wrong section.");
    metadata(32);
    opaque.push({ opcode: op, offset: body - 9, size: end - body + 9 });
  }
  if (size < 54) throw invalid("MCAP file is too short.");
  const magic = new Uint8Array([137, 77, 67, 65, 80, 48, 13, 10]);
  if (!same(await load(0, 8), magic) || !same(await load(size - 8, 8), magic)) {
    throw invalid("MCAP major-0 magic mismatch.");
  }
  const footerAt = size - 37, footer = await header(footerAt, size - 8);
  if (footer.op !== 2 || footer.length !== 20 || footer.end !== size - 8) {
    throw invalid("MCAP Footer must be the final exact 20-byte record.");
  }
  const fd = createView(await load(footer.body, 20)),
    summaryStart = safe(fd.getBigUint64(0, true)),
    offsetStart = safe(fd.getBigUint64(8, true)),
    summaryCrc = fd.getUint32(16, true);
  if (
    summaryStart > footerAt || offsetStart > footerAt || (!summaryStart && offsetStart) ||
    offsetStart && offsetStart < summaryStart
  ) throw invalid("MCAP Footer summary extents are inconsistent.");
  const first = await header(8, footerAt);
  if (first.op !== 1) throw invalid("MCAP Header must be first.");
  const hc = cursor(first.body, first.end);
  profile = await hc.string();
  library = await hc.string();
  let at = first.end;
  while (at < footerAt) {
    const h = await header(at, footerAt);
    if (h.op === 15) {
      if (h.length !== 4) throw invalid("MCAP DataEnd is exactly 4 bytes.");
      dataEnd = at;
      dataCrc = createView(await load(h.body, 4)).getUint32(0, true);
      at = h.end;
      break;
    }
    if ([8, 10, 11, 13].includes(h.op)) throw invalid("MCAP summary-only record occurs in the data section.");
    await record(h.op, h.body, h.end);
    at = h.end;
  }
  if (dataEnd < 0) throw invalid("MCAP data section lacks DataEnd.");
  if (summaryStart ? at !== summaryStart : at !== footerAt) {
    throw invalid("MCAP summary start does not follow DataEnd.");
  }
  const groupStop = offsetStart || footerAt, seenGroups = new Set<number>();
  let group = -1;
  while (at < groupStop) {
    const h = await header(at, groupStop);
    if (![3, 4, 8, 10, 11, 13].includes(h.op)) throw invalid("Record is not permitted in MCAP summary.");
    if (h.op !== group) {
      if (seenGroups.has(h.op)) throw invalid("MCAP summary opcode group repeats.");
      seenGroups.add(h.op);
      group = h.op;
    }
    if (h.op === 3 || h.op === 4) {
      if (h.length < 2) throw invalid("Truncated MCAP summary definition.");
      const id = createView(await load(h.body, 2)).getUint16(0, true);
      if (id !== 0 && h.op === 3 && !schemas.has(id) || h.op === 4 && !channels.has(id)) {
        throw invalid("MCAP summary definition is absent from the data section.");
      }
      await definition(h.op, h.body, h.end);
    } else {
      metadata(32);
      opaque.push({ opcode: h.op, offset: at, size: h.end - at });
    }
    at = h.end;
  }
  while (at < footerAt) {
    const h = await header(at, footerAt);
    if (h.op !== 14 || h.length < 17) throw invalid("Invalid MCAP SummaryOffset framing.");
    at = h.end;
  }
  const summaryUnit = {
    offset: summaryStart || footerAt,
    length: footerAt + 25 - (summaryStart || footerAt),
    crc: summaryCrc,
  };
  const integrity = options.verifySummary === false
    ? { scope: "summary" as const, status: summaryCrc ? "pending" as const : "not-provided" as const }
    : await check(source, opening, opened, summaryUnit, "summary");
  const dataUnit = { offset: 0, length: dataEnd, crc: dataCrc };
  const schemaOutput = [...schemas.values()].reduce((n, schema) => n + schema.data.length, 0);
  charge(opening, opened, "outputBytes", schemaOutput);
  const schemasPublic = Object.freeze(
    [...schemas.values()].map(({ tail: _, data, ...rest }) => Object.freeze({ ...rest, data: new Uint8Array(data) })),
  );
  const channelsPublic = Object.freeze([...channels.values()].map(({ tail: _, ...rest }) => Object.freeze(rest)));
  opening.signal?.throwIfAborted();
  return Object.freeze(
    new Recording({
      source,
      identity,
      stability,
      opening,
      maxRead: policy.read,
      count,
      columns,
      chunks,
      attachments,
      dataUnit,
      summaryUnit,
      library,
      recordingProfile: profile,
      work: Object.freeze({ ...opened }),
      integrity: Object.freeze(integrity),
      opaque: Object.freeze(opaque.map((x) => Object.freeze(x))),
      schemas: schemasPublic,
      channels: channelsPublic,
      metadata: Object.freeze(meta.map((x) => Object.freeze(x))),
    }),
  );
}

export type {
  McapAttachmentType,
  McapCallOptionsType,
  McapChannelType,
  McapFile,
  McapIntegrityType,
  McapMessageType,
  McapOpenOptionsType,
  McapPageOptionsType,
  McapPageType,
  McapReadOptionsType,
  McapReadType,
  McapSchemaType,
  McapVerifyOptionsType,
  McapWorkType,
} from "./types.ts";
