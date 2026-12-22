/** The opened Parquet dataset: physical numeric column reads. @module */
import type {
  ParquetColumnType,
  ParquetDataset,
  ParquetPageEvidenceType,
  ParquetPolicyType,
  ParquetReadOptionsType,
  ParquetReadType,
  ParquetRowGroupType,
} from "./types.ts";
import { levels, values, width } from "./values.ts";
import { type GroupType, page, type PageType, required } from "./metadata.ts";
import { Compact, limit, Meter, NeedMore } from "./compact.ts";
import { assertInteger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import { unpackSnappy } from "../../archive/snappy-block.ts";
import { crc32 } from "../../hash.ts";
import type { Ledgers } from "../../format/owners.ts";

/** What `openParquet` hands to the dataset. */
export interface DatasetStateType {
  /** The checked source; reads go through it. */
  readonly source: ByteSource;
  /** The open signal. A read signal can add cancellation but cannot replace it. */
  readonly signal: AbortSignal | undefined;
  readonly policy: ParquetPolicyType;
  readonly ledgers: Ledgers;
  readonly lifetime: FormatLedger;
  /** The bound caller open ledger. */
  readonly opening: FormatLedger | undefined;
  readonly rows: number;
  readonly columns: readonly ParquetColumnType[];
  readonly rowGroups: readonly ParquetRowGroupType[];
  /** Parsed row groups with their column chunks, in file order. */
  readonly groups: readonly GroupType[];
  readonly work: FormatWorkType;
}

/** The value `openParquet` returns. Methods live on the prototype and state is in private fields. */
export class Dataset implements ParquetDataset {
  readonly rows: number;
  readonly columns: readonly ParquetColumnType[];
  readonly rowGroups: readonly ParquetRowGroupType[];
  readonly integrity = "metadata-unverified";
  readonly work: FormatWorkType;
  readonly #state: DatasetStateType;

  constructor(state: DatasetStateType) {
    this.#state = state;
    this.rows = state.rows;
    this.columns = Object.freeze(state.columns);
    this.rowGroups = Object.freeze(state.rowGroups);
    this.work = Object.freeze(state.work);
  }

  async read(columnId: number, supplied: ParquetReadOptionsType = {}): Promise<ParquetReadType> {
    const { columns, rowGroups, policy, source, ledgers, lifetime, opening, rows: rowCount, groups: groupList } =
        this.#state,
      options = { signal: this.#state.signal };
    const opts = { ...supplied };
    assertInteger(columnId, "Parquet column ID");
    const column = columns[columnId];
    if (!column) throw new RangeError("Parquet column ID is absent.");
    if (!column.readable) throw unsupported(column.reason!);
    const signal = options.signal && opts.signal
      ? AbortSignal.any([options.signal, opts.signal])
      : options.signal ?? opts.signal;
    signal?.throwIfAborted();
    const offset = opts.offset ?? 0, length = opts.length ?? rowCount - offset;
    assertInteger(offset, "Parquet row offset");
    assertInteger(length, "Parquet row length");
    if (offset > rowCount || length > rowCount - offset) {
      throw new RangeError("Parquet row selection exceeds the file.");
    }
    if (length > policy.rows) limit("Returned row");
    const owners = ledgers.together([lifetime, opening, ledgers.capture(opts.ledger)], signal);
    // Planning reserves the selected body reads up front. Spend those credits on the same reads
    // during decoding so the ledger refuses oversize plans before I/O and counts each byte once.
    const credits = { sourceBytes: 0, requests: 0 };
    const operation = new FormatBudget(source, {
      ...opts,
      ledger: {
        reserve(kind, count) {
          if ((kind === "sourceBytes" || kind === "requests") && credits[kind] >= count) credits[kind] -= count;
          else owners.reserve(kind, count);
          signal?.throwIfAborted();
        },
        inspect: () => lifetime.inspect(),
      },
    }, signal);
    const readMeter = new Meter(policy, signal);
    const plans: { page: PageType; snappy: boolean; group: number; row: number; selected: boolean }[] = [];
    for (let g = 0; g < groupList.length; g++) {
      const group = groupList[g]!, base = rowGroups[g]!.offset;
      if (length === 0 || base >= offset + length || base + group.rows <= offset) continue;
      const chunk = group.chunks[columnId]!;
      let at = chunk.data, count = 0, uncompressed = 0;
      while (at < chunk.end) {
        if (plans.length >= policy.pages) limit("Page count");
        let lookahead = Math.min(256, policy.header, chunk.end - at), parsed: PageType | undefined;
        for (;;) {
          operation.decoded(lookahead);
          signal?.throwIfAborted();
          const cursor = new Compact((await operation.read(at, lookahead)).slice(), readMeter);
          try {
            parsed = page(cursor, at);
            break;
          } catch (error) {
            if (!(error instanceof NeedMore)) throw error;
            if (lookahead === Math.min(policy.header, chunk.end - at)) {
              if (lookahead === policy.header && lookahead < chunk.end - at) limit("Page header byte");
              throw invalid("Parquet page header is truncated.");
            }
            lookahead = Math.min(lookahead * 2 || 1, policy.header, chunk.end - at);
          }
        }
        const p = required(parsed, "page");
        if (p.rows > group.rows - count) throw invalid("Parquet page row count exceeds its row group.");
        if (p.encoding !== 0) throw unsupported("Parquet selected column requires PLAIN data pages.");
        if (p.version === 1 && (![3, 4].includes(p.definition) || ![3, 4].includes(p.repetition))) {
          throw invalid("Parquet v1 level encoding is invalid.");
        }
        const snappy = chunk.codec === 1 && p.compressed !== false;
        if ((!snappy && p.stored !== p.decoded) || p.stored > chunk.end - at - p.header) {
          throw invalid("Parquet page extent exceeds its chunk or contradicts its compression.");
        }
        if (p.version === 1 && column.optional && p.definition !== 3) {
          throw unsupported("Parquet optional levels require RLE/bit-packed encoding.");
        }
        if (p.version === 2 && (p.repetition !== 0 || (!column.optional && p.definition !== 0))) {
          throw invalid("Parquet flat v2 page level lengths are inconsistent.");
        }
        readMeter.retain(160);
        plans.push({
          page: p,
          snappy,
          group: g,
          row: base + count,
          selected: base + count < offset + length && base + count + p.rows > offset,
        });
        count += p.rows;
        uncompressed = toSafeInteger(
          BigInt(uncompressed) + BigInt(p.decoded + p.header),
          `Parquet ${"uncompressed chunk size"}`,
        );
        at += p.header + p.stored;
      }
      if (count !== group.rows || at !== chunk.end || uncompressed !== chunk.uncompressed) {
        throw invalid("Parquet page totals disagree with column metadata.");
      }
    }
    let bodyBytes = 0, bodyRequests = 0;
    for (const plan of plans) {
      if (plan.selected) {
        if (Math.max(plan.page.stored, plan.page.decoded) > policy.page) limit("Page byte");
        if (plan.snappy) operation.decoded(plan.page.decoded);
        bodyBytes = toSafeInteger(BigInt(bodyBytes) + BigInt(plan.page.stored), `Parquet ${"selected page bytes"}`);
        if (plan.page.stored !== 0) bodyRequests++;
      }
    }
    const work = operation.inspect();
    if (
      bodyBytes > operation.limits.maxSourceBytes - work.sourceBytes ||
      bodyRequests > operation.limits.maxRequests - work.requests
    ) limit("Selected source/request");
    owners.reserve("sourceBytes", bodyBytes);
    owners.reserve("requests", bodyRequests);
    credits.sourceBytes = bodyBytes;
    credits.requests = bodyRequests;
    operation.decoded(bodyBytes);
    const outputBytes = toSafeInteger(
      BigInt(length) * BigInt(width(column.physical) + 1),
      `Parquet ${"output bytes"}`,
    );
    operation.decoded(outputBytes);
    operation.output(outputBytes);
    signal?.throwIfAborted();
    const output = values(column.physical, length), validity = new Uint8Array(length);
    const evidence: ParquetPageEvidenceType[] = [];
    for (const plan of plans) {
      const p = plan.page;
      if (!plan.selected) {
        evidence.push(
          Object.freeze({
            rowGroup: plan.group,
            offset: p.offset,
            rows: p.rows,
            selected: false,
            checksum: "not-read",
          }),
        );
        continue;
      }
      const stored = (await operation.read(p.offset + p.header, p.stored)).slice();
      if (p.crc !== undefined && ((crc32(stored) ^ 0xffffffff) >>> 0) !== p.crc) {
        throw new FormatError("checksum-mismatch", "Parquet selected page CRC32 mismatch.");
      }
      let body = stored;
      if (plan.snappy && p.version === 1) {
        body = unpackSnappy(stored, p.decoded, (size) => {
          if (size !== p.decoded) throw invalid("Parquet Snappy size disagrees with its page header.");
        });
      }
      let start = 0, levelBytes = new Uint8Array();
      if (column.optional) {
        if (p.version === 1) {
          if (body.length < 4) {
            throw invalid("Parquet v1 definition length is truncated.");
          }
          const length = createView(body).getUint32(0, true);
          if (length > body.length - 4) throw invalid("Parquet v1 definition levels exceed the page.");
          start = 4 + length;
          levelBytes = body.subarray(4, start);
        } else {
          if (p.definition > body.length) throw invalid("Parquet v2 definition levels exceed the page.");
          start = p.definition;
          levelBytes = body.subarray(0, start);
        }
      }
      let payload = body.subarray(start);
      if (plan.snappy && p.version === 2) {
        const expected = p.decoded - start;
        if (expected < 0) throw invalid("Parquet v2 level bytes exceed the decoded page extent.");
        payload = unpackSnappy(payload, expected, (size) => {
          if (size !== expected) throw invalid("Parquet Snappy size disagrees with its v2 values extent.");
        });
      }
      const data = createView(payload);
      let present = 0;
      const emit = (row: number, valid: boolean): void => {
        readMeter.step();
        const at = plan.row + row - offset;
        if (valid) {
          const index = present++;
          if (at >= 0 && at < length) {
            validity[at] = 1;
            if (column.physical === 0) {
              if ((index >>> 3) >= payload.length) throw invalid("Parquet PLAIN boolean payload is truncated.");
              (output as Uint8Array)[at] = (payload[index >>> 3]! >>> (index & 7)) & 1;
            } else {
              const position = index * width(column.physical);
              if (position > payload.length - width(column.physical)) {
                throw invalid("Parquet PLAIN numeric payload is truncated.");
              }
              if (column.physical === 2) (output as BigInt64Array)[at] = data.getBigInt64(position, true);
              else {(output as Int32Array | Float32Array | Float64Array)[at] = column.physical === 1
                  ? data.getInt32(position, true)
                  : column.physical === 4
                  ? data.getFloat32(position, true)
                  : data.getFloat64(position, true);}
            }
          }
        }
      };
      try {
        if (column.optional) levels(levelBytes, p.rows, emit, readMeter);
        else for (let row = 0; row < p.rows; row++) emit(row, true);
      } catch (error) {
        if (error instanceof NeedMore) throw invalid("Parquet definition levels are truncated.");
        throw error;
      }
      const expected = column.physical === 0 ? Math.ceil(present / 8) : present * width(column.physical);
      if (payload.length !== expected || (p.nulls !== undefined && p.nulls !== p.rows - present)) {
        throw invalid("Parquet PLAIN byte/null counts disagree with its page header.");
      }
      evidence.push(
        Object.freeze({
          rowGroup: plan.group,
          offset: p.offset,
          rows: p.rows,
          selected: true,
          checksum: p.crc === undefined ? "not-provided" : "crc32-verified",
        }),
      );
    }
    signal?.throwIfAborted();
    return {
      values: output,
      validity,
      pages: Object.freeze(evidence),
      integrity: "selected-pages",
      work: operation.inspect(),
    };
  }
}
