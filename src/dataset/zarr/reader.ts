/** The opened Zarr v2 array: element range reads. @module */
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type {
  ZarrArray,
  ZarrLimitsType,
  ZarrObjectLedger,
  ZarrReadOptionsType,
  ZarrReadType,
  ZarrStore,
  ZarrValuesType,
  ZarrWorkType,
} from "./types.ts";
import { capture, createZarrLedger } from "./ledger.ts";

/** The store and the open-call ledgers that every operation charges. */
export interface ScopeType {
  /** The store's `open`, bound to the store. */
  readonly open: ZarrStore["open"];
  readonly stability: "immutable" | "caller";
  /** The open signal. A read signal can add cancellation but cannot replace it. */
  readonly signal: AbortSignal | undefined;
  readonly lifetime: FormatLedger;
  /** The caller's open ledger; a read ledger that is the same object is not charged twice. */
  readonly external: FormatLedger | undefined;
  readonly lifetimeObjects: ZarrObjectLedger;
  readonly externalObjects: ZarrObjectLedger | undefined;
}

/** What `openZarr` hands to the reader. */
export interface ReaderStateType extends ScopeType {
  /** The array path with a trailing `/`, or empty for the store root. */
  readonly prefix: string;
  readonly maxElements: number;
  readonly maxChunks: number;
  readonly maxSegments: number;
  readonly maxPlanSteps: number;
  /** Byte order (`<`, `>` or `|`), kind (`b`, `i`, `u` or `f`) and byte width from `dtype`. */
  readonly endian: string;
  readonly kind: string;
  readonly width: number;
  /** Element strides inside one chunk, in the stored order. */
  readonly strides: readonly bigint[];
  readonly info: Omit<ZarrArray, "read">;
}

/** The value `openZarr` returns. Methods live on the prototype and state is in private fields. */
export class Reader implements ZarrArray {
  readonly path: string;
  readonly shape: readonly number[];
  readonly chunks: readonly number[];
  readonly dtype: string;
  readonly order: ZarrArray["order"];
  readonly separator: ZarrArray["separator"];
  readonly elements: number;
  readonly chunkBytes: number;
  readonly fillValue: ZarrArray["fillValue"];
  readonly work: ZarrWorkType;
  readonly #state: ReaderStateType;

  constructor(state: ReaderStateType) {
    this.#state = state;
    ({
      path: this.path,
      shape: this.shape,
      chunks: this.chunks,
      dtype: this.dtype,
      order: this.order,
      separator: this.separator,
      elements: this.elements,
      chunkBytes: this.chunkBytes,
      fillValue: this.fillValue,
      work: this.work,
    } = state.info);
  }

  async read(opts: ZarrReadOptionsType = {}): Promise<ZarrReadType> {
    const { prefix, maxElements, maxChunks, maxSegments, maxPlanSteps, endian, kind, width, strides } = this.#state,
      { shape, chunks, separator, elements, chunkBytes, fillValue } = this,
      operation = (opts: ZarrLimitsType) => operate(this.#state, opts);
    opts = { ...opts };
    const offset = opts.offset ?? 0, count = opts.count ?? elements - offset;
    assertInteger(offset, "Zarr element offset");
    assertInteger(count, "Zarr element count");
    if (offset > elements || count > elements - offset) throw new RangeError("Zarr selection exceeds array.");
    if (count > maxElements || BigInt(count) * BigInt(shape.length) > BigInt(maxPlanSteps)) {
      throw new FormatError("budget-exceeded", "Zarr selection element/planning limit exceeded.");
    }
    const current = operation(opts);
    current.signal?.throwIfAborted();
    const coordinates: number[] = new Array(shape.length);
    let remainder = BigInt(offset);
    for (let axis = shape.length - 1; axis >= 0; axis--) {
      const length = BigInt(shape[axis]!);
      coordinates[axis] = length ? Number(remainder % length) : 0;
      if (length) remainder /= length;
    }
    // Output order follows logical C coordinates. Stored strides alone encode F
    // layout, so a caller never needs to transpose the returned typed array.
    const keys = new Map<string, ByteSource | undefined>(),
      segments: { readonly key: string; readonly offset: number; count: number; readonly output: number }[] = [];
    for (let index = 0; index < count; index++) {
      const keyParts: string[] = [];
      let stored = 0n;
      for (let axis = 0; axis < shape.length; axis++) {
        const coordinate = BigInt(coordinates[axis]!), chunk = BigInt(chunks[axis]!);
        keyParts.push((coordinate / chunk).toString());
        stored += (coordinate % chunk) * strides[axis]!;
      }
      const key = prefix + (keyParts.length ? keyParts.join(separator) : "0"),
        position = toSafeInteger(stored * BigInt(width), "Zarr extent");
      if (!keys.has(key)) {
        if (keys.size >= maxChunks) throw new FormatError("budget-exceeded", "Zarr selected chunk limit exceeded.");
        keys.set(key, undefined);
      }
      const last = segments.at(-1);
      if (last && last.key === key && last.offset + last.count * width === position && last.count * width < 65536) {
        last.count++;
      } else {
        if (segments.length >= maxSegments) {
          throw new FormatError("budget-exceeded", "Zarr selected segment limit exceeded.");
        }
        segments.push({ key, offset: position, count: 1, output: index });
      }
      for (let axis = shape.length - 1; axis >= 0; axis--) {
        coordinates[axis] = coordinates[axis]! + 1;
        if (coordinates[axis]! < shape[axis]!) break;
        coordinates[axis] = 0;
      }
    }
    for (const key of keys.keys()) {
      const source = await current.lookup(key);
      if (source && source.size !== chunkBytes) {
        throw invalid("Zarr uncompressed chunk size differs from its full declared shape.");
      }
      if (!source && fillValue === null) {
        throw unsupported("Missing Zarr chunk has null/undefined fill; no numeric values are fabricated.");
      }
      keys.set(key, source);
    }
    let bytes = 0, requests = 0;
    for (const segment of segments) {
      if (keys.get(segment.key)) {
        bytes += segment.count * width;
        requests++;
      }
    }
    current.admit(bytes, requests);
    current.reserve("decodedBytes", toSafeInteger(BigInt(count) * BigInt(width), "Zarr extent"));
    current.reserve("outputBytes", toSafeInteger(BigInt(count) * BigInt(width + 1), "Zarr extent"));
    current.signal?.throwIfAborted();
    const values: ZarrValuesType = kind === "f"
      ? width === 4 ? new Float32Array(count) : new Float64Array(count)
      : width === 8
      ? kind === "i" ? new BigInt64Array(count) : new BigUint64Array(count)
      : kind === "b" || (kind === "u" && width === 1)
      ? new Uint8Array(count)
      : kind === "i" && width === 1
      ? new Int8Array(count)
      : width === 2
      ? kind === "i" ? new Int16Array(count) : new Uint16Array(count)
      : kind === "i"
      ? new Int32Array(count)
      : new Uint32Array(count);
    const fillMask = new Uint8Array(count), budgets = new Map<string, FormatBudget>();
    for (const segment of segments) {
      const source = keys.get(segment.key);
      let data: DataView | undefined;
      if (source) {
        let budget = budgets.get(segment.key);
        if (!budget) {
          budget = current.budget(source);
          budgets.set(segment.key, budget);
        }
        data = createView(await budget.read(segment.offset, segment.count * width));
      }
      for (let item = 0; item < segment.count; item++) {
        const output = segment.output + item, at = item * width;
        if (width === 8 && kind !== "f") {
          (values as BigInt64Array | BigUint64Array)[output] = data
            ? kind === "i" ? data.getBigInt64(at, endian === "<") : data.getBigUint64(at, endian === "<")
            : fillValue as bigint;
        } else {
          const value = !data
            ? fillValue as number
            : kind === "b"
            ? data.getUint8(at) ? 1 : 0
            : kind === "f"
            ? width === 4 ? data.getFloat32(at, endian === "<") : data.getFloat64(at, endian === "<")
            : width === 1
            ? kind === "i" ? data.getInt8(at) : data.getUint8(at)
            : width === 2
            ? kind === "i" ? data.getInt16(at, endian === "<") : data.getUint16(at, endian === "<")
            : kind === "i"
            ? data.getInt32(at, endian === "<")
            : data.getUint32(at, endian === "<");
          (values as Exclude<ZarrValuesType, BigInt64Array | BigUint64Array>)[output] = value;
        }
        if (!source) fillMask[output] = 1;
      }
    }
    current.signal?.throwIfAborted();
    return { values, fillMask, integrity: "not-provided", work: current.inspect() };
  }
}

/** Known physical byte/request cost is reserved before output. Read credits ensure
 * FormatBudget still checks exact extents without charging aggregate owners twice. */
export function operate(scope: ScopeType, opts: ZarrLimitsType) {
  const { open, stability, lifetime, external, lifetimeObjects, externalObjects } = scope;
  const options = { signal: scope.signal };
  const signal = options.signal && opts.signal
    ? AbortSignal.any([options.signal, opts.signal])
    : options.signal ?? opts.signal;
  const own = createFormatLedger(opts),
    objects = createZarrLedger(opts.maxObjects),
    extra = opts.ledger,
    extraObjects = opts.objectLedger;
  let byteCredit = 0, requestCredit = 0;
  const reserve = (kind: keyof FormatWorkType, count: number): void => {
    own.reserve(kind, count);
    lifetime.reserve(kind, count);
    external?.reserve(kind, count);
    if (extra && extra !== external) extra.reserve(kind, count);
  };
  const admit = (bytes: number, requests: number): void => {
    reserve("sourceBytes", bytes);
    reserve("requests", requests);
    byteCredit += bytes;
    requestCredit += requests;
  };
  const relay: FormatLedger = {
    reserve(kind, count) {
      if (kind === "sourceBytes") {
        if (count > byteCredit) throw new Error("Zarr source credit invariant.");
        byteCredit -= count;
      } else if (kind === "requests") {
        if (count > requestCredit) throw new Error("Zarr request credit invariant.");
        requestCredit -= count;
      } else reserve(kind, count);
    },
    inspect: own.inspect,
  };
  return {
    signal,
    reserve,
    admit,
    budget: (source: ByteSource) => new FormatBudget(source, { ...opts, ledger: relay }, signal),
    inspect: (): ZarrWorkType => ({ ...own.inspect(), objects: objects.inspect() }),
    async lookup(key: string): Promise<ByteSource | undefined> {
      signal?.throwIfAborted();
      objects.reserve(1);
      lifetimeObjects.reserve(1);
      externalObjects?.reserve(1);
      if (extraObjects && extraObjects !== externalObjects) extraObjects.reserve(1);
      const source = await open(key, signal ? { signal } : {});
      signal?.throwIfAborted();
      return source === undefined ? undefined : capture(source, stability);
    },
  };
}
