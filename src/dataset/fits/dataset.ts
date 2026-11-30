/** The opened FITS file: primary and image HDU reads and checksum verification. @module */
import { assertInteger, FormatBudget, resolveLimits } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type {
  FitsDataset,
  FitsHduType,
  FitsReadOptionsType,
  FitsReadType,
  FitsValuesType,
  FitsVerificationType,
} from "./types.ts";
import { sum32 } from "./parse.ts";

/** What `openFits` hands to the dataset. */
export interface DatasetStateType {
  /** The caller's source with `read` bound to it. */
  readonly source: ByteSource;
  /** The open signal. A call signal can add cancellation but cannot replace it. */
  readonly signal: AbortSignal | undefined;
  /** Charges the dataset's own ledger and the caller's open ledger. */
  readonly lifetime: FormatLedger;
  /** The caller's open ledger; a call ledger that is the same object is not charged twice. */
  readonly opening: FormatLedger | undefined;
  readonly maxElements: number;
  readonly hdus: readonly FitsHduType[];
  readonly identity: string | undefined;
  readonly stability: ByteSource["stability"];
  readonly work: FormatWorkType;
}

/** The value `openFits` returns. Methods live on the prototype and state is in private fields. */
export class Dataset implements FitsDataset {
  readonly hdus: readonly FitsHduType[];
  readonly work: FormatWorkType;
  readonly source: FitsDataset["source"];
  readonly #state: DatasetStateType;

  constructor(state: DatasetStateType) {
    const { identity, stability } = state;
    this.#state = state;
    this.hdus = Object.freeze(state.hdus);
    this.work = state.work;
    this.source = Object.freeze({
      ...(identity === undefined ? {} : { identity }),
      stability: stability ?? "unverified",
    });
  }

  async read(id: number, opts: FitsReadOptionsType = {}): Promise<FitsReadType> {
    const { maxElements } = this.#state, find = this.#find.bind(this), operation = this.#operation.bind(this);
    opts = { ...opts };
    const hdu = find(id),
      offset = opts.offset ?? 0,
      count = opts.count ?? hdu.elements - offset,
      scale = opts.scale ?? "raw";
    assertInteger(offset, "FITS element offset");
    assertInteger(count, "FITS element count");
    if (offset > hdu.elements || count > hdu.elements - offset) {
      throw new RangeError("FITS selected elements exceed array.");
    }
    if (count > maxElements) throw new FormatError("budget-exceeded", "FITS selected element limit exceeded.");
    if (scale !== "raw" && scale !== "physical") throw new TypeError("Invalid FITS scaling mode.");
    if (scale === "physical" && hdu.bitpix === 64) {
      throw unsupported("Physical scaling of FITS 64-bit integers is not supported; read exact raw BigInt values.");
    }
    const width = Math.abs(hdu.bitpix) / 8, bytes = count * width;
    const { budget: work, signal } = operation(opts, bytes, Math.ceil(bytes / 65536));
    const outputWidth = scale === "physical" ? 8 : width;
    work.decoded(bytes);
    work.output(count * (outputWidth + 1));
    signal?.throwIfAborted();
    const values: FitsValuesType = scale === "physical" || hdu.bitpix === -64
      ? new Float64Array(count)
      : hdu.bitpix === 8
      ? new Uint8Array(count)
      : hdu.bitpix === 16
      ? new Int16Array(count)
      : hdu.bitpix === 32
      ? new Int32Array(count)
      : hdu.bitpix === 64
      ? new BigInt64Array(count)
      : new Float32Array(count);
    const undefinedMask = new Uint8Array(count);
    for (let at = 0; at < bytes; at += 65536) {
      const chunk = await work.read(hdu.dataOffset + offset * width + at, Math.min(65536, bytes - at));
      const data = createView(chunk);
      for (let i = 0; i < chunk.length; i += width) {
        const index = (at + i) / width;
        if (hdu.bitpix === 64) {
          const value = data.getBigInt64(i, false);
          (values as BigInt64Array)[index] = value;
          undefinedMask[index] = value === hdu.blank ? 1 : 0;
        } else {
          const value = hdu.bitpix === 8
            ? data.getUint8(i)
            : hdu.bitpix === 16
            ? data.getInt16(i, false)
            : hdu.bitpix === 32
            ? data.getInt32(i, false)
            : hdu.bitpix === -32
            ? data.getFloat32(i, false)
            : data.getFloat64(i, false);
          const missing = Number.isNaN(value) || (hdu.blank !== undefined && BigInt(value) === hdu.blank);
          undefinedMask[index] = missing ? 1 : 0;
          (values as Exclude<FitsValuesType, BigInt64Array>)[index] = scale === "physical"
            ? value * hdu.bscale + hdu.bzero
            : value;
        }
      }
    }
    signal?.throwIfAborted();
    return {
      values,
      undefinedMask,
      bitpix: hdu.bitpix,
      scale,
      integrity: hdu.datasum === undefined && hdu.checksum === undefined ? "not-provided" : "pending",
      work: work.inspect(),
    };
  }
  async verify(
    id: number,
    opts: FormatLimitsType & { readonly signal?: AbortSignal } = {},
  ): Promise<FitsVerificationType> {
    const find = this.#find.bind(this), operation = this.#operation.bind(this);
    opts = { ...opts };
    const hdu = find(id), bytes = hdu.headerBytes + hdu.paddedDataBytes;
    const { budget: work, signal } = operation(
      opts,
      bytes,
      Math.ceil(hdu.headerBytes / 65536) + Math.ceil(hdu.paddedDataBytes / 65536),
    );
    work.decoded(bytes);
    let headerSum = 0, dataSum = 0;
    for (let at = 0; at < hdu.headerBytes; at += 65536) {
      headerSum = sum32(await work.read(hdu.headerOffset + at, Math.min(65536, hdu.headerBytes - at)), headerSum);
    }
    for (let at = 0; at < hdu.paddedDataBytes; at += 65536) {
      dataSum = sum32(await work.read(hdu.dataOffset + at, Math.min(65536, hdu.paddedDataBytes - at)), dataSum);
    }
    if (hdu.datasum !== undefined && dataSum !== hdu.datasum) {
      throw new FormatError("checksum-mismatch", "FITS DATASUM does not match padded data.");
    }
    const total = headerSum + dataSum, folded = ((total >>> 0) + Math.floor(total / 0x100000000)) >>> 0;
    if (hdu.checksum !== undefined && folded !== 0xffffffff) {
      throw new FormatError("checksum-mismatch", "FITS CHECKSUM does not match padded HDU.");
    }
    signal?.throwIfAborted();
    return {
      datasum: hdu.datasum === undefined ? "not-provided" : "verified",
      checksum: hdu.checksum === undefined ? "not-provided" : "verified",
      work: work.inspect(),
    };
  }

  #find(id: number): FitsHduType {
    assertInteger(id, "FITS HDU id");
    const hdu = this.hdus[id];
    if (!hdu) throw new RangeError("Unknown FITS HDU id.");
    return hdu;
  }

  /** Reserve the complete known physical cost before allocating selected output. Read credits
   * preserve actual per-operation counters without charging aggregate owners twice. */
  #operation(
    opts: FormatLimitsType & { readonly signal?: AbortSignal },
    bytes: number,
    requests: number,
  ): { budget: FormatBudget; signal: AbortSignal | undefined } {
    const { source, lifetime, opening } = this.#state, options = { signal: this.#state.signal };
    const signal = options.signal && opts.signal
      ? AbortSignal.any([options.signal, opts.signal])
      : options.signal ?? opts.signal;
    signal?.throwIfAborted();
    const limits = resolveLimits(opts);
    if (bytes > limits.maxSourceBytes || requests > limits.maxRequests) {
      throw new FormatError("budget-exceeded", "FITS known source cost exceeds operation policy.");
    }
    const extra = opts.ledger;
    const reserve = (kind: keyof FormatWorkType, count: number): void => {
      lifetime.reserve(kind, count);
      if (extra && extra !== opening) extra.reserve(kind, count);
    };
    reserve("sourceBytes", bytes);
    reserve("requests", requests);
    let byteCredit = bytes, requestCredit = requests;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        if (kind === "sourceBytes") {
          if (count > byteCredit) throw new Error("FITS source credit invariant.");
          byteCredit -= count;
        } else if (kind === "requests") {
          if (count > requestCredit) throw new Error("FITS request credit invariant.");
          requestCredit -= count;
        } else reserve(kind, count);
      },
      inspect: lifetime.inspect,
    };
    return { budget: new FormatBudget(source, { ...opts, ledger }, signal), signal };
  }
}
