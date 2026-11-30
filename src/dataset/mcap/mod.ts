/** Inspect bounded, uncompressed MCAP major-0 recordings over an explicit borrowed source. @module */
import { resolveLimit } from "../../integer.ts";
import { assertInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { McapFile, McapOpenOptionsType } from "./types.ts";
import { Recording } from "./file.ts";
import { authority, charge, check, fresh, safe, same } from "./work.ts";
import type { SourceStateType } from "./work.ts";
import { Context } from "./field.ts";
import type { PolicyType } from "./field.ts";
import { Records } from "./parse.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** The MCAP major-0 magic, at both ends of the file. */
const magic = new Uint8Array([137, 77, 67, 65, 80, 48, 13, 10]);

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
  const policy: PolicyType = {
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
  const source: SourceStateType = { size, read, verify: policy.verify };
  const context = new Context(source, opening, opened, policy), records = new Records(context);
  const { schemas, channels } = records;
  if (size < 54) throw invalid("MCAP file is too short.");
  if (!same(await context.load(0, 8), magic) || !same(await context.load(size - 8, 8), magic)) {
    throw invalid("MCAP major-0 magic mismatch.");
  }
  // Footer: the last record before the trailing magic. It locates the summary and the summary offsets.
  const footerAt = size - 37, footer = await records.header(footerAt, size - 8);
  if (footer.op !== 2 || footer.length !== 20 || footer.end !== size - 8) {
    throw invalid("MCAP Footer must be the final exact 20-byte record.");
  }
  const fd = createView(await context.load(footer.body, 20)),
    summaryStart = safe(fd.getBigUint64(0, true)),
    offsetStart = safe(fd.getBigUint64(8, true)),
    summaryCrc = fd.getUint32(16, true);
  if (
    summaryStart > footerAt || offsetStart > footerAt || (!summaryStart && offsetStart) ||
    offsetStart && offsetStart < summaryStart
  ) throw invalid("MCAP Footer summary extents are inconsistent.");
  // Data section: Header first, then records up to DataEnd.
  const first = await records.header(8, footerAt);
  if (first.op !== 1) throw invalid("MCAP Header must be first.");
  const hc = context.field(first.body, first.end);
  const profile = await hc.string(), library = await hc.string();
  let at = first.end, dataEnd = -1, dataCrc = 0;
  while (at < footerAt) {
    const h = await records.header(at, footerAt);
    if (h.op === 15) {
      if (h.length !== 4) throw invalid("MCAP DataEnd is exactly 4 bytes.");
      dataEnd = at;
      dataCrc = createView(await context.load(h.body, 4)).getUint32(0, true);
      at = h.end;
      break;
    }
    if ([8, 10, 11, 13].includes(h.op)) throw invalid("MCAP summary-only record occurs in the data section.");
    await records.record(h.op, h.body, h.end);
    at = h.end;
  }
  if (dataEnd < 0) throw invalid("MCAP data section lacks DataEnd.");
  if (summaryStart ? at !== summaryStart : at !== footerAt) {
    throw invalid("MCAP summary start does not follow DataEnd.");
  }
  // Summary section: grouped by opcode. Definitions here must repeat ones from the data section.
  const groupStop = offsetStart || footerAt, seenGroups = new Set<number>();
  let group = -1;
  while (at < groupStop) {
    const h = await records.header(at, groupStop);
    if (![3, 4, 8, 10, 11, 13].includes(h.op)) throw invalid("Record is not permitted in MCAP summary.");
    if (h.op !== group) {
      if (seenGroups.has(h.op)) throw invalid("MCAP summary opcode group repeats.");
      seenGroups.add(h.op);
      group = h.op;
    }
    if (h.op === 3 || h.op === 4) {
      if (h.length < 2) throw invalid("Truncated MCAP summary definition.");
      const id = createView(await context.load(h.body, 2)).getUint16(0, true);
      if (id !== 0 && h.op === 3 && !schemas.has(id) || h.op === 4 && !channels.has(id)) {
        throw invalid("MCAP summary definition is absent from the data section.");
      }
      await records.definition(h.op, h.body, h.end);
    } else {
      context.metadata(32);
      records.opaque.push({ opcode: h.op, offset: at, size: h.end - at });
    }
    at = h.end;
  }
  while (at < footerAt) {
    const h = await records.header(at, footerAt);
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
      count: records.count,
      columns: records.columns,
      chunks: records.chunks,
      attachments: records.attachments,
      dataUnit,
      summaryUnit,
      library,
      recordingProfile: profile,
      work: Object.freeze({ ...opened }),
      integrity: Object.freeze(integrity),
      opaque: Object.freeze(records.opaque.map((x) => Object.freeze(x))),
      schemas: schemasPublic,
      channels: channelsPublic,
      metadata: Object.freeze(records.meta.map((x) => Object.freeze(x))),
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
