/** One selected HDF5 contiguous numeric dataset: its descriptor, value reads and raw byte source. @module */
import { assertAtMost, assertInteger, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type {
  Hdf5CallOptionsType,
  Hdf5Dataset,
  Hdf5DatatypeType,
  Hdf5LinkType,
  Hdf5ReadOptionsType,
  Hdf5ReadType,
  Hdf5ValuesType,
  Hdf5WorkType,
} from "./types.ts";
import { single } from "./store.ts";
import type { Store } from "./store.ts";
import { address, authority, combined, fresh, missing, zero } from "./work.ts";
import type { AuthorityType, WorkType } from "./work.ts";

/** Reads a version-one integer or IEEE float datatype message. Other classes fail. */
function datatype(bytes: Uint8Array): Hdf5DatatypeType {
  if (bytes.length < 16) throw invalid("Truncated HDF5 datatype.");
  const d = createView(bytes),
    version = bytes[0]! >>> 4,
    kind = bytes[0]! & 15,
    flags = d.getUint32(0, true) >>> 8,
    width = d.getUint32(4, true);
  if (version !== 1 || ![1, 2, 4, 8].includes(width)) {
    throw unsupported("HDF5 datatype version/width is outside this numeric profile.");
  }
  if (d.getUint16(8, true) !== 0 || d.getUint16(10, true) !== width * 8) {
    throw unsupported("HDF5 datatype must have full precision and zero bit offset.");
  }
  const endian = flags & 1 ? "big" : "little";
  if (kind === 0) {
    if (bytes.length !== 16) throw invalid("HDF5 integer datatype extent is invalid.");
    zero(bytes.subarray(12), "integer datatype");
    if (flags & ~9) throw unsupported("HDF5 integer padding/bitfields are outside this profile.");
    return Object.freeze({ kind: flags & 8 ? "signed" : "unsigned", bytes: width as 1 | 2 | 4 | 8, endian });
  }
  if (kind !== 1 || (width !== 4 && width !== 8) || bytes.length < 24) {
    throw unsupported("HDF5 datatype is not a supported integer or IEEE float.");
  }
  if (bytes.length !== 24) throw invalid("HDF5 float datatype extent is invalid.");
  zero(bytes.subarray(20), "float datatype");
  const small = width === 4;
  if (
    flags !== ((small ? 0x1f20 : 0x3f20) | (flags & 1)) || bytes[12] !== (small ? 23 : 52) ||
    bytes[13] !== (small ? 8 : 11) || bytes[14] !== 0 || bytes[15] !== (small ? 23 : 52) ||
    d.getUint32(16, true) !== (small ? 127 : 1023)
  ) throw unsupported("HDF5 floating datatype is not standard IEEE binary32/binary64.");
  return Object.freeze({ kind: "float", bytes: width, endian });
}
/** Allocates the typed array for `length` values of the datatype. */
function values(length: number, type: Hdf5DatatypeType): Hdf5ValuesType {
  if (type.kind === "float") return type.bytes === 4 ? new Float32Array(length) : new Float64Array(length);
  if (type.kind === "signed") {
    return type.bytes === 1
      ? new Int8Array(length)
      : type.bytes === 2
      ? new Int16Array(length)
      : type.bytes === 4
      ? new Int32Array(length)
      : new BigInt64Array(length);
  }
  return type.bytes === 1
    ? new Uint8Array(length)
    : type.bytes === 2
    ? new Uint16Array(length)
    : type.bytes === 4
    ? new Uint32Array(length)
    : new BigUint64Array(length);
}

/** What a selected dataset keeps after its object header has been read. */
interface DatasetStateType {
  readonly store: Store;
  /** The `dataset()` call's owners and signal. Reads and sources charge them as parents. */
  readonly auth: AuthorityType;
  /** Work of the `dataset()` call. */
  readonly work: WorkType;
  readonly identity: string | undefined;
  readonly stability: ByteSource["stability"];
}

/**
 * Reads the object header of the direct hard link `name` and returns its dataset.
 *
 * Soft links are never followed. Groups, external storage, filter pipelines and unallocated storage fail.
 */
export async function openDataset(
  store: Store,
  opening: AuthorityType,
  links: readonly Hdf5LinkType[],
  source: { readonly identity: string | undefined; readonly stability: ByteSource["stability"] },
  name: string,
  call: Hdf5CallOptionsType,
): Promise<Hdf5Dataset> {
  const policy = store.policy;
  const auth = authority({ ...call }, opening), work = fresh();
  auth.signal?.throwIfAborted();
  if (typeof name !== "string" || name.length > policy.name) throw new TypeError("HDF5 dataset name exceeds policy.");
  const link = links.find((link) => link.name === name);
  if (!link || link.kind !== "hard") {
    throw unsupported("Select an existing direct hard link; soft links are never followed.");
  }
  const objectAddress = link.objectAddress!;
  const items = await store.messages(auth, work, objectAddress);
  if (single(items, 17, false)) throw unsupported("Selected HDF5 link is a group, not a dataset.");
  if (single(items, 7, false) || single(items, 11, false)) {
    throw unsupported("External storage and filter pipelines are outside this profile.");
  }
  const type = datatype(single(items, 3)!);
  const space = single(items, 1)!;
  if (space.length < 8 || space[0] !== 1) throw unsupported("HDF5 profile requires dataspace version one.");
  const rank = space[1]!, flags = space[2]!;
  assertAtMost(rank, policy.rank, "HDF5 rank");
  if (flags & ~1) throw unsupported("HDF5 dataspace flags are outside this profile.");
  zero(space.subarray(3, 8), "dataspace");
  const expected = 8 + rank * 8 * (flags & 1 ? 2 : 1);
  if (space.length !== expected) throw invalid("HDF5 dataspace extent is invalid.");
  const sv = createView(space);
  let product = 1n;
  const shape: number[] = [];
  for (let i = 0; i < rank; i++) {
    const dim = sv.getBigUint64(8 + i * 8, true);
    shape.push(toSafeInteger(dim, "HDF5 dimension"));
    product *= dim;
    if (flags & 1) {
      const max = sv.getBigUint64(8 + rank * 8 + i * 8, true);
      if (max !== missing && max < dim) throw invalid("HDF5 maximum dimension is smaller than current dimension.");
    }
  }
  const elements = toSafeInteger(product, "HDF5 element count"),
    byteLength = toSafeInteger(product * BigInt(type.bytes), "HDF5 dataset bytes");
  const layout = single(items, 8)!;
  if (layout.length < 2 || layout[0] !== 3 || layout[1] !== 1) {
    throw unsupported("HDF5 profile requires version-three contiguous layout.");
  }
  if (layout.length !== 24) throw invalid("HDF5 contiguous layout extent is invalid.");
  const lv = createView(layout),
    dataAddress = address(lv, 2),
    stored = toSafeInteger(lv.getBigUint64(10, true), "HDF5 stored size");
  zero(layout.subarray(18), "contiguous layout");
  if (stored !== byteLength) {
    throw unsupported("HDF5 unallocated or mismatched contiguous storage is not synthesized.");
  }
  if (dataAddress === undefined && byteLength !== 0) {
    throw unsupported("HDF5 nonempty unallocated data has no stored values.");
  }
  if (dataAddress !== undefined) assertExtent(store.end, dataAddress, byteLength);
  const dataset = new Dataset(
    { name, objectAddress, shape: Object.freeze(shape), elements, datatype: type, dataAddress, byteLength },
    { store, auth, work, identity: source.identity, stability: source.stability },
  );
  return Object.freeze(dataset);
}

/** The value `dataset()` returns. Methods live on the prototype and state is in private fields. */
export class Dataset implements Hdf5Dataset {
  readonly name: string;
  readonly objectAddress: number;
  readonly shape: readonly number[];
  readonly elements: number;
  readonly datatype: Hdf5DatatypeType;
  readonly dataAddress: number | undefined;
  readonly byteLength: number;
  readonly integrity = "not-provided" as const;
  readonly #state: DatasetStateType;

  constructor(
    descriptor: Omit<Hdf5Dataset, "integrity" | "work" | "read" | "source">,
    state: DatasetStateType,
  ) {
    this.name = descriptor.name;
    this.objectAddress = descriptor.objectAddress;
    this.shape = descriptor.shape;
    this.elements = descriptor.elements;
    this.datatype = descriptor.datatype;
    this.dataAddress = descriptor.dataAddress;
    this.byteLength = descriptor.byteLength;
    this.#state = state;
  }

  /** A snapshot of the `dataset()` call's work. */
  get work(): Hdf5WorkType {
    return Object.freeze({ ...this.#state.work });
  }

  async read(input: Hdf5ReadOptionsType = {}): Promise<Hdf5ReadType> {
    const { store } = this.#state, type = this.datatype, dataAddress = this.dataAddress;
    const next = { ...input };
    const a = authority(next, this.#state.auth), w = fresh();
    a.signal?.throwIfAborted();
    const pick = this.#selection(next);
    store.plan(a, w, (dataAddress ?? 0) + pick.offset * type.bytes, pick.bytes, true, true);
    const out = values(pick.count, type);
    const little = type.endian === "little";
    for (let pos = 0; pos < pick.bytes; pos += 65536) {
      const length = Math.min(65536, pick.bytes - pos),
        packed = await store.collect(a, dataAddress! + pick.offset * type.bytes + pos, length),
        d = createView(packed);
      for (let j = 0; j < length; j += type.bytes) {
        const i = (pos + j) / type.bytes;
        if (out instanceof BigInt64Array) out[i] = d.getBigInt64(j, little);
        else if (out instanceof BigUint64Array) out[i] = d.getBigUint64(j, little);
        else {
          out[i] = type.kind === "float"
            ? (type.bytes === 4 ? d.getFloat32(j, little) : d.getFloat64(j, little))
            : type.kind === "signed"
            ? (type.bytes === 1 ? d.getInt8(j) : type.bytes === 2 ? d.getInt16(j, little) : d.getInt32(j, little))
            : (type.bytes === 1 ? d.getUint8(j) : type.bytes === 2 ? d.getUint16(j, little) : d.getUint32(j, little));
        }
      }
    }
    a.signal?.throwIfAborted();
    return { values: out, integrity: "not-provided", work: Object.freeze({ ...w }) };
  }

  source(input: Hdf5CallOptionsType = {}): ByteSource {
    const { store, identity, stability } = this.#state;
    const { objectAddress, dataAddress, byteLength } = this;
    const a = authority({ ...input }, this.#state.auth);
    a.signal?.throwIfAborted();
    return Object.freeze({
      size: byteLength,
      ...(identity === undefined
        ? {}
        : { identity: JSON.stringify(["hdf5-contiguous", identity, objectAddress, dataAddress, byteLength]) }),
      ...(stability === undefined ? {} : { stability }),
      async read(offset: number, length: number, call: { readonly signal?: AbortSignal } = {}): Promise<Uint8Array> {
        const signal = combined(a.signal, call.signal), borrowed = { ...a, signal };
        signal?.throwIfAborted();
        assertExtent(byteLength, offset, length);
        assertAtMost(length, store.policy.read, "HDF5 raw selected bytes");
        const w = fresh();
        store.plan(borrowed, w, (dataAddress ?? 0) + offset, length, true, true);
        return await store.collect(borrowed, (dataAddress ?? 0) + offset, length);
      },
    });
  }

  /** Checks an element interval against the dataset and the read limits. */
  #selection(next: Hdf5ReadOptionsType): { offset: number; count: number; bytes: number } {
    const { policy } = this.#state.store, elements = this.elements;
    const offset = next.offset ?? 0;
    assertInteger(offset, "HDF5 element offset");
    if (offset > elements) throw new RangeError("HDF5 element offset exceeds dataset.");
    const count = next.count ?? elements - offset;
    assertInteger(count, "HDF5 element count");
    if (count > elements - offset) throw new RangeError("HDF5 element interval exceeds dataset.");
    assertAtMost(count, policy.elements, "HDF5 selected elements");
    const bytes = count * this.datatype.bytes;
    assertAtMost(bytes, policy.read, "HDF5 selected bytes");
    return { offset, count, bytes };
  }
}
