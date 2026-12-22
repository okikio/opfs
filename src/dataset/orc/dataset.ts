/** The opened ORC dataset: selected physical column reads. @module */
import { Bits, Bytes, Integers, values, width } from "./values.ts";
import { encoding, type SelectedType, stream, type StreamType, type TypeType } from "./metadata.ts";
import { limit, Meter, Wire } from "./wire.ts";
import type {
  OrcColumnType,
  OrcDataset,
  OrcPolicyType,
  OrcReadOptionsType,
  OrcReadType,
  OrcStripeReadType,
  OrcStripeType,
  OrcValuesType,
} from "./types.ts";
import { assertInteger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { Ledgers } from "../../format/owners.ts";

/** What `openOrc` hands to the dataset. */
export interface DatasetStateType {
  /** The checked source; reads go through it. */
  readonly source: ByteSource;
  /** The open signal. A read signal can add cancellation but cannot replace it. */
  readonly signal: AbortSignal | undefined;
  readonly policy: OrcPolicyType;
  readonly ledgers: Ledgers;
  readonly lifetime: FormatLedger;
  /** The bound caller open ledger. */
  readonly opening: FormatLedger | undefined;
  readonly rows: number;
  readonly columns: readonly OrcColumnType[];
  readonly stripes: readonly OrcStripeType[];
  /** The schema types in footer order; stripe encodings and streams are checked against it. */
  readonly types: readonly TypeType[];
  readonly formatVersion: OrcDataset["formatVersion"];
  readonly contentLengthBasis: OrcDataset["contentLengthBasis"];
  readonly work: FormatWorkType;
}

/** The value `openOrc` returns. Methods live on the prototype and state is in private fields. */
export class Dataset implements OrcDataset {
  readonly rows: number;
  readonly columns: readonly OrcColumnType[];
  readonly stripes: readonly OrcStripeType[];
  readonly formatVersion: OrcDataset["formatVersion"];
  readonly contentLengthBasis: OrcDataset["contentLengthBasis"];
  readonly integrity = "none";
  readonly work: FormatWorkType;
  readonly #state: DatasetStateType;

  constructor(state: DatasetStateType) {
    this.#state = state;
    this.rows = state.rows;
    this.columns = Object.freeze(state.columns);
    this.stripes = Object.freeze(state.stripes);
    this.formatVersion = state.formatVersion;
    this.contentLengthBasis = state.contentLengthBasis;
    this.work = Object.freeze(state.work);
  }

  async read(columnId: number, supplied: OrcReadOptionsType = {}): Promise<OrcReadType> {
    const { columns, stripes, types, policy, source, ledgers, lifetime, opening, rows } = this.#state,
      options = { signal: this.#state.signal };
    const opts = { ...supplied };
    assertInteger(columnId, "ORC column ID");
    const column = columns.find((column) => column.id === columnId);
    if (!column) throw new RangeError("ORC column ID is absent.");
    if (!column.supported) throw unsupported(column.reason!);
    const signal = options.signal && opts.signal
      ? AbortSignal.any([options.signal, opts.signal])
      : options.signal ?? opts.signal;
    signal?.throwIfAborted();
    const offset = opts.offset ?? 0, length = opts.length ?? rows - offset;
    assertInteger(offset, "ORC row offset");
    assertInteger(length, "ORC row length");
    if (offset > rows || length > rows - offset) throw new RangeError("ORC row selection exceeds the file.");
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
    readMeter.retain(64);
    const selected: SelectedType[] = [];
    let inputBytes = 0, requests = 0, decodedRows = 0;
    for (const stripe of stripes) {
      if (length === 0 || stripe.rowOffset >= offset + length || stripe.rowOffset + stripe.rows <= offset) continue;
      if (stripe.footerBytes > policy.stripeFooter) limit("Stripe footer byte");
      operation.decoded(stripe.footerBytes);
      signal?.throwIfAborted();
      const cursor = new Wire(
        (await operation.read(stripe.offset + stripe.indexBytes + stripe.dataBytes, stripe.footerBytes)).slice(),
        readMeter,
      );
      readMeter.retain(64);
      const streams: Omit<StreamType, "offset">[] = [], encodings: number[] = [];
      cursor.fields({
        1: (t) => {
          if (readMeter.streams >= policy.streams) limit("Stream count");
          readMeter.streams++;
          streams.push(stream(cursor.message(t)));
        },
        2: (t) => {
          if (encodings.length >= types.length) throw invalid("ORC stripe has excess column encodings.");
          encodings.push(encoding(cursor.message(t)));
        },
        3: (t) => {
          cursor.text(t);
        },
        4: () => {
          throw unsupported("ORC encrypted stripe variants are unsupported.");
        },
      });
      if (encodings.length !== types.length) throw invalid("ORC stripe encoding count disagrees with schema.");
      if (encodings[column.id] !== 0) {
        throw unsupported("ORC selected column requires DIRECT encoding; RLEv2/dictionaries are unsupported.");
      }
      let at = stripe.offset, indexBytes = 0;
      const dataStart = stripe.offset + stripe.indexBytes, footerStart = dataStart + stripe.dataBytes;
      readMeter.retain(streams.length * 16 + 96);
      const identities = new Set<string>();
      let present: StreamType | undefined, data: StreamType | undefined;
      for (const stream of streams) {
        const identity = `${stream.column}:${stream.kind}`;
        if (stream.column >= types.length || identities.has(identity)) {
          throw invalid("ORC stream column/kind is invalid or repeated.");
        }
        identities.add(identity);
        const next = toSafeInteger(BigInt(at) + BigInt(stream.length), `ORC ${"stream end"}`);
        const indexStream = stream.kind >= 6;
        if (indexStream) {
          if (at > dataStart || next > dataStart) throw invalid("ORC index stream exceeds its declared section.");
          indexBytes = toSafeInteger(BigInt(indexBytes) + BigInt(stream.length), `ORC ${"index stream bytes"}`);
        } else if (at < dataStart || next > footerStart) {
          throw invalid("ORC data stream exceeds its declared section.");
        }
        if (stream.column === 0 && stream.kind < 6) {
          throw unsupported("ORC root value/presence streams are outside the flat profile.");
        }
        if (stream.column === column.id && !indexStream) {
          const extent = { ...stream, offset: at };
          if (stream.kind === 0) present = extent;
          else if (stream.kind === 1) data = extent;
          else throw unsupported("ORC selected numeric column has an unsupported stream role.");
        }
        at = next;
      }
      if (indexBytes !== stripe.indexBytes || at !== footerStart) {
        throw invalid("ORC stream lengths disagree with stripe sections.");
      }
      const stored = toSafeInteger(
        BigInt(present?.length ?? 0) + BigInt(data?.length ?? 0),
        `ORC ${"selected stream bytes"}`,
      );
      inputBytes = toSafeInteger(BigInt(inputBytes) + BigInt(stored), `ORC ${"aggregate selected stream bytes"}`);
      if (inputBytes > policy.input) limit("Selected stream byte");
      requests += Number((present?.length ?? 0) !== 0) + Number((data?.length ?? 0) !== 0);
      decodedRows = toSafeInteger(BigInt(decodedRows) + BigInt(stripe.rows), `ORC ${"decoded rows"}`);
      selected.push({ stripe, ...(present ? { present } : {}), ...(data ? { data } : {}), stored });
    }
    readMeter.admitSteps(decodedRows);
    const current = operation.inspect();
    if (
      inputBytes > operation.limits.maxSourceBytes - current.sourceBytes ||
      requests > operation.limits.maxRequests - current.requests
    ) limit("Selected source/request");
    owners.reserve("sourceBytes", inputBytes);
    owners.reserve("requests", requests);
    credits.sourceBytes = inputBytes;
    credits.requests = requests;
    const outputBytes = toSafeInteger(BigInt(length) * BigInt(width(column.kind) + 1), `ORC ${"output bytes"}`);
    operation.decoded(inputBytes);
    operation.decoded(
      toSafeInteger(
        BigInt(decodedRows) * BigInt(width(column.kind) + 1) + BigInt(outputBytes),
        `ORC ${"decoded/copy bytes"}`,
      ),
    );
    operation.output(outputBytes);
    signal?.throwIfAborted();
    const output = values(column.kind, length), validity = new Uint8Array(length), evidence: OrcStripeReadType[] = [];
    for (const plan of selected) {
      const read = async (stream: StreamType | undefined): Promise<Uint8Array> =>
        stream && stream.length !== 0 ? (await operation.read(stream.offset, stream.length)).slice() : new Uint8Array();
      const presentBytes = await read(plan.present), dataBytes = await read(plan.data);
      const present = plan.present ? new Bits(presentBytes, readMeter) : undefined;
      const boolean = column.kind === 0 ? new Bits(dataBytes, readMeter) : undefined;
      const byte = column.kind === 1 ? new Bytes(dataBytes, readMeter) : undefined;
      const integers = column.kind >= 2 && column.kind <= 4 ? new Integers(dataBytes, readMeter) : undefined;
      const dataView = createView(dataBytes);
      let position = 0, presentCount = 0;
      for (let row = 0; row < plan.stripe.rows; row++) {
        readMeter.step();
        const valid = present ? present.next() : true;
        const target = plan.stripe.rowOffset + row - offset;
        if (!valid) continue;
        presentCount++;
        let value: number | bigint;
        if (boolean) value = Number(boolean.next());
        else if (byte) {
          const raw = byte.next();
          value = raw < 128 ? raw : raw - 256;
        } else if (integers) {
          const raw = integers.next(), bits = width(column.kind) * 8;
          if (raw < -(1n << BigInt(bits - 1)) || raw >= (1n << BigInt(bits - 1))) {
            throw invalid("ORC integer exceeds its declared signed width.");
          }
          value = column.kind === 4 ? raw : Number(raw);
        } else {
          if (position > dataBytes.length - width(column.kind)) throw invalid("ORC IEEE value stream is truncated.");
          value = column.kind === 5 ? dataView.getFloat32(position, true) : dataView.getFloat64(position, true);
          position += width(column.kind);
        }
        if (target >= 0 && target < length) {
          validity[target] = 1;
          if (typeof value === "bigint") (output as BigInt64Array)[target] = value;
          else (output as Exclude<OrcValuesType, BigInt64Array>)[target] = value;
        }
      }
      present?.end();
      boolean?.end();
      byte?.end();
      integers?.end();
      if ((column.kind === 5 || column.kind === 6) && position !== dataBytes.length) {
        throw invalid("ORC IEEE stream has trailing bytes.");
      }
      if (!plan.data && presentCount !== 0) throw invalid("ORC non-null column values have no DATA stream.");
      readMeter.retain(64);
      evidence.push(
        Object.freeze({
          id: plan.stripe.id,
          rows: plan.stripe.rows,
          selectedRows: Math.max(
            0,
            Math.min(plan.stripe.rowOffset + plan.stripe.rows, offset + length) -
              Math.max(plan.stripe.rowOffset, offset),
          ),
          storedBytes: plan.stored,
          encoding: "DIRECT",
        }),
      );
    }
    signal?.throwIfAborted();
    return {
      values: output,
      validity,
      stripes: Object.freeze(evidence),
      integrity: "none",
      scope: "selected-column-stripes",
      work: operation.inspect(),
    };
  }
}
