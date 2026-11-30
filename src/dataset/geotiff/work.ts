/** Work counters, budget owners, sample helpers and checked source reads that GeoTIFF open and reads share. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import { isBytes, toView } from "../../bytes.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { GeotiffCallOptionsType, GeotiffImageType, GeotiffSampleType, GeotiffValuesType } from "./types.ts";
/** The work counters that the reader changes. */
export interface WorkType {
  sourceBytes: number;
  requests: number;
  decodedBytes: number;
  outputBytes: number;
  images: number;
  entries: number;
  chunks: number;
  spans: number;
  metadataBytes: number;
}
/** One owner of a read: its ledger and its limits. */
export interface OwnerType {
  identity: FormatLedger;
  reserve: FormatLedger["reserve"];
}
/** The limits of one read and of each parent read that composes it. */
export interface AuthorityType {
  owners: readonly OwnerType[];
  signal: AbortSignal | undefined;
}
/** Private details of one image that reads need. */
export interface ImageType {
  public: GeotiffImageType;
  offsets: Float64Array;
  lengths: Float64Array;
  bytes: number;
  across: number;
}
/** One row span to copy from a strip or tile into the window. */
export interface SpanType {
  offset: number;
  length: number;
  output: number;
}
/** Returns work counters with every count at zero. */
export function fresh(): WorkType {
  return {
    sourceBytes: 0,
    requests: 0,
    decodedBytes: 0,
    outputBytes: 0,
    images: 0,
    entries: 0,
    chunks: 0,
    spans: 0,
    metadataBytes: 0,
  };
}
/** Reject unsafe products before they become an offset, table size or typed-array allocation. */
export function product(...values: number[]): number {
  let n = 1;
  for (const v of values) {
    assertInteger(v, "GeoTIFF extent");
    if (v && n > Number.MAX_SAFE_INTEGER / v) throw invalid("GeoTIFF extent exceeds safe integer range.");
    n *= v;
  }
  return n;
}
/** Combines two optional signals into one that aborts when either aborts. */
function combined(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  return a && b && a !== b ? AbortSignal.any([a, b]) : a ?? b;
}
/** Bind each foreign callback once and retain every ancestor's finite budget. */
export function authority(options: GeotiffCallOptionsType, parent?: AuthorityType): AuthorityType {
  const owners = [...(parent?.owners ?? [])];
  for (const ledger of [createFormatLedger(options), ...(options.ledger ? [options.ledger] : [])]) {
    if (owners.some((o) => o.identity === ledger)) continue;
    const { reserve, inspect } = ledger;
    if (typeof reserve !== "function" || typeof inspect !== "function") {
      throw new TypeError("GeoTIFF ledger requires reserve and inspect.");
    }
    owners.push({ identity: ledger, reserve: reserve.bind(ledger) });
  }
  assertAtMost(owners.length, 16, "GeoTIFF inherited budget owners");
  return { owners, signal: combined(parent?.signal, options.signal) };
}
/** Charges work to the counters and to each ledger of the read. */
export function charge(auth: AuthorityType, work: WorkType, key: keyof FormatWorkType, n: number): void {
  assertInteger(n, "GeoTIFF work");
  auth.signal?.throwIfAborted();
  for (const owner of auth.owners) {
    owner.reserve(key, n);
    auth.signal?.throwIfAborted();
  }
  work[key] += n;
}
/** Allocates the typed array for `count` samples of the sample format. */
export function valuesOf(kind: GeotiffSampleType, count: number): GeotiffValuesType {
  switch (kind) {
    case "u8":
      return new Uint8Array(count);
    case "u16":
      return new Uint16Array(count);
    case "i16":
      return new Int16Array(count);
    case "u32":
      return new Uint32Array(count);
    case "i32":
      return new Int32Array(count);
    case "f32":
      return new Float32Array(count);
    case "f64":
      return new Float64Array(count);
  }
}
/** Keep TIFF sample representation separate from photometric rendering and nodata policy. */
export function sampleOf(bits: number, format: number): GeotiffSampleType {
  if (format === 1 && [8, 16, 32].includes(bits)) return bits === 8 ? "u8" : bits === 16 ? "u16" : "u32";
  if (format === 2 && [16, 32].includes(bits)) return bits === 16 ? "i16" : "i32";
  if (format === 3 && [32, 64].includes(bits)) return bits === 32 ? "f32" : "f64";
  throw unsupported("Unsupported GeoTIFF sample width or format.");
}
/** Reads one sample of the sample format. */
export function numberAt(v: DataView, offset: number, sample: GeotiffSampleType, little: boolean): number {
  switch (sample) {
    case "u8":
      return v.getUint8(offset);
    case "u16":
      return v.getUint16(offset, little);
    case "i16":
      return v.getInt16(offset, little);
    case "u32":
      return v.getUint32(offset, little);
    case "i32":
      return v.getInt32(offset, little);
    case "f32":
      return v.getFloat32(offset, little);
    case "f64":
      return v.getFloat64(offset, little);
  }
}
/** The borrowed source as the open call captured it. */
export interface SourceStateType {
  readonly size: number;
  /** The caller's `read`, bound to the caller's source. */
  readonly read: ByteSource["read"];
}
/** Fails when `offset` and `length` do not name an extent inside the source. */
export function extent(source: SourceStateType, offset: number, length: number): void {
  assertInteger(offset, "GeoTIFF offset");
  assertInteger(length, "GeoTIFF length");
  if (offset > source.size || length > source.size - offset) throw invalid("GeoTIFF extent exceeds source.");
}
/** Charges a read's source, request, decoded and output work before any source callback runs. */
export function reserve(auth: AuthorityType, work: WorkType, sourceBytes: number, requests: number, output = 0): void {
  charge(auth, work, "sourceBytes", sourceBytes);
  charge(auth, work, "requests", requests);
  charge(auth, work, "decodedBytes", sourceBytes);
  charge(auth, work, "outputBytes", output);
  auth.signal?.throwIfAborted();
}
/** Copy before the next callback can reuse a provider's scratch view. Reservations precede allocation. */
export async function collect(
  source: SourceStateType,
  offset: number,
  length: number,
  auth: AuthorityType,
): Promise<Uint8Array> {
  const out = new Uint8Array(length);
  for (let at = 0; at < length; at += 65536) {
    auth.signal?.throwIfAborted();
    const n = Math.min(65536, length - at),
      value = await source.read(offset + at, n, auth.signal ? { signal: auth.signal } : {});
    auth.signal?.throwIfAborted();
    if (!isBytes(value)) throw invalid("GeoTIFF source returned non-bytes.");
    const bytes = toView(value);
    if (bytes.byteLength !== n) throw invalid("GeoTIFF source returned an incomplete extent.");
    out.set(bytes, at);
  }
  return out;
}
