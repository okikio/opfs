/** Bounded physical numeric Parquet previews over a borrowed stable byte source. @module */
import type {
  ParquetColumnType,
  ParquetDataset,
  ParquetOpenOptionsType,
  ParquetPolicyType,
  ParquetRowGroupType,
} from "./types.ts";
import { width } from "./values.ts";
import { type ChunkType, group, type GroupType, required, schema, type SchemaType } from "./metadata.ts";
import { Compact, limit, Meter, NeedMore } from "./compact.ts";
import { Ledgers } from "../../format/owners.ts";
import { Dataset } from "./dataset.ts";
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Open bounded metadata, then preview selected physical numeric values.
 *
 * File metadata is unverified input even when selected page bodies have CRCs.
 * The caller keeps source ownership and must provide stable replay evidence.
 */
export async function openParquet(
  input: ByteSource,
  supplied: ParquetOpenOptionsType = {},
): Promise<ParquetDataset> {
  const options = { ...supplied };
  if (options.allowUnverifiedSource !== undefined && typeof options.allowUnverifiedSource !== "boolean") {
    throw new TypeError("Parquet unverified-source policy must be boolean.");
  }
  const { size, identity, stability } = input;
  assertInteger(size, "Parquet source size");
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("Parquet identity must be a bounded string.");
  }
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown Parquet source stability.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported("Parquet requires stable replay evidence.");
  }
  const readSource = input.read.bind(input);
  const source: ByteSource = Object.freeze({
    size,
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
    read: readSource,
  });
  const policy: ParquetPolicyType = {
    footer: options.maxFooterBytes ?? 8 * 1024 * 1024,
    header: options.maxPageHeaderBytes ?? 65536,
    page: options.maxPageBytes ?? 8 * 1024 * 1024,
    columns: options.maxColumns ?? 1024,
    groups: options.maxRowGroups ?? 4096,
    compact: options.maxCompactValues ?? 1048576,
    depth: options.maxDepth ?? 32,
    string: options.maxStringBytes ?? 65536,
    retained: options.maxRetainedMetadataBytes ?? 8 * 1024 * 1024,
    pages: options.maxPages ?? 65536,
    rows: options.maxRows ?? 1048576,
  };
  for (const [name, count] of Object.entries(policy)) assertInteger(count, `Parquet maximum ${name}`);
  const lifetime = createFormatLedger(options),
    ledgers = new Ledgers(lifetime),
    opening = ledgers.capture(options.ledger);
  const budget = new FormatBudget(
    source,
    { ...options, ledger: ledgers.together([lifetime, opening], options.signal) },
    options.signal,
  );
  const meter = new Meter(policy, options.signal);
  const metadata = async (offset: number, length: number): Promise<Uint8Array> => {
    budget.decoded(length);
    options.signal?.throwIfAborted();
    return (await budget.read(offset, length)).slice();
  };
  if (size < 12) throw invalid("Parquet file is too short.");
  const tail = await metadata(size - 8, 8);
  const magic = createView(tail).getUint32(4, true);
  if (magic === 0x45524150) throw unsupported("Parquet encrypted footers are unsupported.");
  if (magic !== 0x31524150) throw invalid("Parquet footer magic mismatch.");
  const footerLength = createView(tail).getUint32(0, true);
  if (footerLength > policy.footer) limit("Footer byte");
  if (footerLength > size - 12) throw invalid("Parquet footer overlaps its leading magic.");
  const footerOffset = size - 8 - footerLength;
  if (createView(await metadata(0, 4)).getUint32(0, true) !== 0x31524150) {
    throw invalid("Parquet leading magic mismatch.");
  }
  const footer = new Compact(await metadata(footerOffset, footerLength), meter);
  let version: number | undefined,
    schemaList: SchemaType[] | undefined,
    rows: number | undefined,
    groups: GroupType[] | undefined;
  try {
    footer.fields({
      1: (t) => {
        version = footer.number(t);
      },
      2: (t) => {
        schemaList = footer.list(t, 12, policy.columns + 1, () => schema(footer));
      },
      3: (t) => {
        rows = footer.number(t, 64);
      },
      4: (t) => {
        groups = footer.list(t, 12, policy.groups, () => group(footer, policy.columns));
      },
      8: () => {
        throw unsupported("Parquet footer encryption is unsupported.");
      },
      9: () => {
        throw unsupported("Parquet signed/encrypted footer metadata is unsupported.");
      },
    });
  } catch (error) {
    if (error instanceof NeedMore) throw invalid("Parquet footer is truncated.");
    throw error;
  }
  if (footer.at !== footerLength) throw invalid("Parquet footer has trailing bytes.");
  if (required(version, "file version") !== 1 && version !== 2) {
    throw unsupported("Parquet file metadata version is unsupported.");
  }
  const fields = required(schemaList, "schema"),
    groupList = required(groups, "row groups"),
    rowCount = required(rows, "file rows");
  const root = fields[0];
  if (!root || root.physical !== undefined || root.children !== fields.length - 1) {
    throw unsupported("Parquet requires a flat root schema.");
  }
  const names = new Set<string>();
  const columns: ParquetColumnType[] = [];
  for (let i = 1; i < fields.length; i++) {
    const field = fields[i]!;
    if (
      field.physical === undefined || field.children !== undefined || (field.repetition !== 0 && field.repetition !== 1)
    ) throw unsupported("Parquet nested/repeated schemas are unsupported.");
    if (field.physical > 7 || names.has(field.name)) {
      throw invalid("Parquet physical type or duplicate column name is invalid.");
    }
    if (field.typeLength === 0 || (field.physical === 7 && field.typeLength === undefined)) {
      throw invalid("Parquet fixed or declared type length is absent or zero.");
    }
    names.add(field.name);
    let reason = field.annotated
      ? "Logical annotations are unsupported."
      : width(field.physical) === 0
      ? "Physical type is outside the numeric profile."
      : undefined;
    for (const group of groupList) {
      const chunk = group.chunks[i - 1];
      if (
        !chunk || chunk.physical !== field.physical || chunk.path.length !== 1 || chunk.path[0] !== field.name ||
        chunk.values !== group.rows
      ) throw invalid("Parquet column chunk disagrees with the flat schema or row count.");
      if (chunk.codec !== 0 && chunk.codec !== 1) reason ??= "Compression is unsupported.";
      if (chunk.dictionary !== undefined || chunk.encodings.some((encoding) => encoding !== 0 && encoding !== 3)) {
        reason ??= "Value encoding/dictionaries are unsupported.";
      }
    }
    meter.retain(128);
    columns.push(
      Object.freeze({
        id: i - 1,
        name: field.name,
        physical: field.physical,
        optional: field.repetition === 1,
        readable: reason === undefined,
        ...(reason === undefined ? {} : { reason }),
      }),
    );
  }
  meter.retain(groupList.length * 64);
  const extents: ChunkType[] = [];
  const rowGroups: ParquetRowGroupType[] = [];
  let totalRows = 0;
  for (let i = 0; i < groupList.length; i++) {
    const group = groupList[i]!;
    if (group.chunks.length !== columns.length) throw invalid("Parquet row group column count disagrees with schema.");
    rowGroups.push(Object.freeze({ id: i, offset: totalRows, rows: group.rows }));
    totalRows = toSafeInteger(BigInt(totalRows) + BigInt(group.rows), `Parquet ${"total rows"}`);
    for (const chunk of group.chunks) {
      // Native empty columns can use the required zero page-offset sentinel.
      // It represents no physical extent and must never authorize page reads.
      if (chunk.stored === 0) {
        if (chunk.values !== 0 || chunk.uncompressed !== 0 || chunk.dictionary !== undefined) {
          throw invalid("Parquet empty column declares values, decoded bytes or a dictionary.");
        }
        if (chunk.data === 0) continue;
      }
      if (chunk.start < 4 || chunk.end > footerOffset || chunk.data < chunk.start || chunk.data > chunk.end) {
        throw invalid("Parquet column chunk extent is outside data bytes.");
      }
      if (chunk.stored !== 0) extents.push(chunk);
    }
  }
  if (totalRows !== rowCount) throw invalid("Parquet row groups disagree with file row count.");
  extents.sort((a, b) => a.start - b.start);
  for (let i = 1; i < extents.length; i++) {
    if (extents[i]!.start < extents[i - 1]!.end) throw invalid("Parquet column chunks overlap.");
  }
  options.signal?.throwIfAborted();
  return Object.freeze(
    new Dataset({
      source,
      signal: options.signal,
      policy,
      ledgers,
      lifetime,
      opening,
      rows: rowCount,
      columns,
      rowGroups,
      groups: groupList,
      work: budget.inspect(),
    }),
  );
}

export type {
  ParquetColumnType,
  ParquetDataset,
  ParquetOpenOptionsType,
  ParquetPageEvidenceType,
  ParquetReadOptionsType,
  ParquetReadType,
  ParquetRowGroupType,
  ParquetValuesType,
} from "./types.ts";
