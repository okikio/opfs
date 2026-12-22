/** The opened classic netCDF dataset: hyperslab reads of one variable. @module */
import { assertInteger, FormatBudget, resolveLimits, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type {
  NetcdfAttributeType,
  NetcdfDataset,
  NetcdfDimensionType,
  NetcdfReadOptionsType,
  NetcdfReadType,
  NetcdfValuesType,
  NetcdfVariableType,
} from "./types.ts";
import { numberAt, widthOf } from "./parse.ts";

/** What `openNetcdf` hands to the dataset. */
export interface DatasetStateType {
  /** The caller's source with `read` bound to it. */
  readonly source: ByteSource;
  /** The open signal. A read signal can add cancellation but cannot replace it. */
  readonly signal: AbortSignal | undefined;
  /** Charges the dataset's own ledger and the caller's open ledger. */
  /** The dataset's own ledger; read ledgers report its totals. */
  readonly local: FormatLedger;
  readonly lifetime: FormatLedger;
  /** The caller's open ledger; a read ledger that is the same object is not charged twice. */
  readonly opening: FormatLedger | undefined;
  readonly maxElements: number;
  readonly maxSegments: number;
  readonly maxMissingValues: number;
  readonly info: Omit<NetcdfDataset, "read">;
}

/** The value `openNetcdf` returns. Methods live on the prototype and state is in private fields. */
export class Dataset implements NetcdfDataset {
  readonly version: NetcdfDataset["version"];
  readonly records: number;
  readonly recordStride: number;
  readonly headerBytes: number;
  readonly recordVsize: NetcdfDataset["recordVsize"];
  readonly deviations: NetcdfDataset["deviations"];
  readonly dimensions: readonly NetcdfDimensionType[];
  readonly attributes: readonly NetcdfAttributeType[];
  readonly variables: readonly NetcdfVariableType[];
  readonly work: FormatWorkType;
  readonly #state: DatasetStateType;

  constructor(state: DatasetStateType) {
    this.#state = state;
    ({
      version: this.version,
      records: this.records,
      recordStride: this.recordStride,
      headerBytes: this.headerBytes,
      recordVsize: this.recordVsize,
      deviations: this.deviations,
      dimensions: this.dimensions,
      attributes: this.attributes,
      variables: this.variables,
      work: this.work,
    } = state.info);
  }

  async read(id: number, opts: NetcdfReadOptionsType = {}): Promise<NetcdfReadType> {
    const { source, local, lifetime, opening, maxElements, maxSegments, maxMissingValues } = this.#state,
      { variables, recordStride } = this,
      options = { signal: this.#state.signal };
    opts = { ...opts };
    assertInteger(id, "netCDF variable id");
    const variable = variables[id];
    if (!variable) throw new RangeError("Unknown netCDF variable id.");
    const offset = opts.offset ?? 0,
      count = opts.count ?? variable.elements - offset,
      scale = opts.scale ?? "raw",
      missing = opts.missing ?? "attributes";
    assertInteger(offset, "netCDF element offset");
    assertInteger(count, "netCDF element count");
    if (offset > variable.elements || count > variable.elements - offset) {
      throw new RangeError("netCDF selection exceeds variable.");
    }
    if (count > maxElements) throw new FormatError("budget-exceeded", "netCDF selected element limit exceeded.");
    if (scale !== "raw" && scale !== "physical") throw new TypeError("Invalid netCDF scaling policy.");
    if (missing !== "none" && missing !== "attributes" && missing !== "fill") {
      throw new TypeError("Invalid netCDF missing-value policy.");
    }
    if (scale === "physical" && variable.type === "char") {
      throw unsupported("netCDF CHAR has no numeric physical scaling.");
    }
    const signal = options.signal && opts.signal
      ? AbortSignal.any([options.signal, opts.signal])
      : options.signal ?? opts.signal;
    signal?.throwIfAborted();
    const get = (name: string): NetcdfAttributeType | undefined =>
      variable.attributes.find((attribute) => attribute.name === name);
    const scalar = (name: string, fallback: number): number => {
      const attribute = get(name);
      if (!attribute) return fallback;
      if (attribute.type === "char" || attribute.values.length !== 1 || !Number.isFinite(attribute.values[0])) {
        throw unsupported(`netCDF ${name} requires a finite numeric scalar.`);
      }
      return attribute.values[0]!;
    };
    let scaleFactor = 1, addOffset = 0;
    if (scale === "physical") {
      const unsigned = get("_Unsigned");
      if (
        unsigned &&
        (unsigned.type !== "char" || unsigned.values.length !== 5 ||
          String.fromCharCode(...unsigned.values).toLowerCase() !== "false")
      ) throw unsupported("netCDF unsigned interpretation is not implemented for physical scaling.");
      scaleFactor = scalar("scale_factor", 1);
      addOffset = scalar("add_offset", 0);
    }
    const sentinelArrays: (readonly number[])[] = [];
    let sentinelCount = 0;
    if (missing !== "none" && variable.type !== "char") {
      for (const name of ["_FillValue", "missing_value"]) {
        const attribute = get(name);
        if (!attribute) continue;
        if (attribute.type !== variable.type || (name === "_FillValue" && attribute.values.length !== 1)) {
          throw unsupported(`netCDF ${name} requires stored-type ${name === "_FillValue" ? "scalar" : "values"}.`);
        }
        if (attribute.values.length > maxMissingValues - sentinelCount) {
          throw new FormatError("budget-exceeded", "netCDF interpreted missing-value count limit exceeded.");
        }
        sentinelCount += attribute.values.length;
        sentinelArrays.push(attribute.values);
      }
      if (missing === "fill" && !get("_FillValue")) {
        if (sentinelCount >= maxMissingValues) {
          throw new FormatError("budget-exceeded", "netCDF interpreted missing-value count limit exceeded.");
        }
        sentinelCount++;
        sentinelArrays.push([
          variable.type === "byte"
            ? -127
            : variable.type === "short"
            ? -32767
            : variable.type === "int"
            ? -2147483647
            : 9.969209968386869e36,
        ]);
      }
    }
    const width = widthOf(variable.type), bytes = toSafeInteger(BigInt(count) * BigInt(width), "netCDF extent");
    const segments: { offset: number; elements: number }[] = [];
    let remaining = count, element = offset;
    while (remaining) {
      if (segments.length >= maxSegments) {
        throw new FormatError("budget-exceeded", "netCDF selected segment limit exceeded.");
      }
      const slab = variable.record ? Math.floor(element / variable.recordElements) : 0,
        inner = variable.record ? element % variable.recordElements : element;
      const elements = Math.min(
        remaining,
        variable.record ? variable.recordElements - inner : remaining,
        65536 / width,
      );
      segments.push({
        offset: toSafeInteger(
          BigInt(variable.offset) + BigInt(slab) * BigInt(recordStride) + BigInt(inner) * BigInt(width),
          "netCDF extent",
        ),
        elements,
      });
      remaining -= elements;
      element += elements;
    }
    const limits = resolveLimits(opts);
    if (bytes > limits.maxSourceBytes || segments.length > limits.maxRequests) {
      throw new FormatError("budget-exceeded", "netCDF known source cost exceeds operation policy.");
    }
    const extra = opts.ledger;
    const reserve = (kind: keyof FormatWorkType, count: number): void => {
      lifetime.reserve(kind, count);
      if (extra && extra !== opening) extra.reserve(kind, count);
    };
    reserve("sourceBytes", bytes);
    reserve("requests", segments.length);
    let sourceCredit = bytes, requestCredit = segments.length;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        if (kind === "sourceBytes") {
          if (count > sourceCredit) throw new Error("netCDF source credit invariant.");
          sourceCredit -= count;
        } else if (kind === "requests") {
          if (count > requestCredit) throw new Error("netCDF request credit invariant.");
          requestCredit -= count;
        } else reserve(kind, count);
      },
      inspect: local.inspect,
    };
    const budget = new FormatBudget(source, { ...opts, ledger }, signal);
    budget.decoded(toSafeInteger(BigInt(bytes) + BigInt(sentinelCount) * 8n, "netCDF extent"));
    budget.output(toSafeInteger(BigInt(count) * BigInt((scale === "physical" ? 8 : width) + 1), "netCDF extent"));
    signal?.throwIfAborted();
    const sentinels = new Set<number>();
    for (const array of sentinelArrays) for (const value of array) sentinels.add(value);
    const values: NetcdfValuesType = scale === "physical" || variable.type === "double"
      ? new Float64Array(count)
      : variable.type === "byte"
      ? new Int8Array(count)
      : variable.type === "char"
      ? new Uint8Array(count)
      : variable.type === "short"
      ? new Int16Array(count)
      : variable.type === "int"
      ? new Int32Array(count)
      : new Float32Array(count);
    const undefinedMask = new Uint8Array(count);
    let output = 0;
    for (const segment of segments) {
      const data = createView(await budget.read(segment.offset, segment.elements * width));
      for (let index = 0; index < segment.elements; index++) {
        const value = numberAt(data, index * width, variable.type);
        undefinedMask[output] =
          missing !== "none" && variable.type !== "char" && (Number.isNaN(value) || sentinels.has(value)) ? 1 : 0;
        // Sentinels belong to the stored domain, so apply the physical conversion after testing them.
        values[output++] = scale === "physical" ? value * scaleFactor + addOffset : value;
      }
    }
    signal?.throwIfAborted();
    return {
      values,
      undefinedMask,
      type: variable.type,
      scale,
      missing,
      integrity: "not-provided",
      work: budget.inspect(),
    };
  }
}
