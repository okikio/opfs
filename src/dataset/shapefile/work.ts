/** Budget owners, work counters, field helpers and checked component reads that the Shapefile open call and layer share. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import { isBytes, toView } from "../../bytes.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { ShapefileCallOptionsType, ShapefileKindType } from "./types.ts";
/** A captured component source: its size, identity and reader. */
export interface SourceType {
  size: number;
  read: ByteSource["read"];
  identity: string | undefined;
  stability: ByteSource["stability"];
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
/** The work counters that the reader changes. */
export interface WorkType {
  sourceBytes: number;
  requests: number;
  decodedBytes: number;
  outputBytes: number;
  metadataBytes: number;
  records: number;
  points: number;
  parts: number;
  indexChecks: number;
}
/** Record index columns, as typed arrays. */
export interface ColumnsType {
  offset: Float64Array;
  length: Float64Array;
  type: Uint8Array;
  points: Uint32Array;
  parts: Uint32Array;
  bounds: Float64Array;
}
/** Returns work counters with every count at zero. */
export function fresh(): WorkType {
  return {
    sourceBytes: 0,
    requests: 0,
    decodedBytes: 0,
    outputBytes: 0,
    metadataBytes: 0,
    records: 0,
    points: 0,
    parts: 0,
    indexChecks: 0,
  };
}
/** Maps a shape type number to its kind. */
export function kind(type: number): ShapefileKindType {
  switch (type) {
    case 0:
      return "null";
    case 1:
      return "point";
    case 3:
      return "polyline";
    case 5:
      return "polygon";
    case 8:
      return "multipoint";
    default:
      throw unsupported("Only Null, Point, PolyLine, Polygon and MultiPoint 2D Shapefile types are supported.");
  }
}
/** Combines two optional signals into one that aborts when either aborts. */
function combined(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  return a && b && a !== b ? AbortSignal.any([a, b]) : a ?? b;
}
/** Each distinct borrowed ledger is bound once; local ancestor quotas cannot be reset by children. */
export function authority(options: ShapefileCallOptionsType, parent?: AuthorityType): AuthorityType {
  const owners = [...(parent?.owners ?? [])];
  for (const ledger of [createFormatLedger(options), ...(options.ledger ? [options.ledger] : [])]) {
    if (owners.some((o) => o.identity === ledger)) continue;
    const { reserve, inspect } = ledger;
    if (typeof reserve !== "function" || typeof inspect !== "function") {
      throw new TypeError("Shapefile ledger requires reserve and inspect.");
    }
    owners.push({ identity: ledger, reserve: reserve.bind(ledger) });
  }
  assertAtMost(owners.length, 16, "Shapefile inherited budget owners");
  return { owners, signal: combined(parent?.signal, options.signal) };
}
/** Charges work to the counters and to each ledger of the read. */
export function charge(auth: AuthorityType, work: WorkType, key: keyof FormatWorkType, n: number): void {
  assertInteger(n, "Shapefile work");
  auth.signal?.throwIfAborted();
  for (const owner of auth.owners) {
    owner.reserve(key, n);
    auth.signal?.throwIfAborted();
  }
  work[key] += n;
}
/** Copies the size, identity and reader of a source. An unverified source fails unless `allow` is true. */
export function capture(source: ByteSource, allow: boolean): SourceType {
  const { size, identity, stability } = source, read = source.read.bind(source);
  assertInteger(size, "Shapefile component size");
  if (identity !== undefined && (typeof identity !== "string" || !identity.length || identity.length > 8192)) {
    throw new TypeError("Shapefile component identity must contain 1–8192 UTF-16 code units.");
  }
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown Shapefile source stability.");
  }
  if (stability === undefined && !allow) {
    throw unsupported("Shapefile composition requires source stability evidence or allowUnverifiedSource.");
  }
  return { size, identity, stability, read };
}
/** Fails when a coordinate is not finite. */
export function finite(n: number): number {
  if (!Number.isFinite(n)) throw invalid("Shapefile coordinates/bounds must be finite.");
  return n;
}
/** Reads a bounding box of four little-endian doubles. */
export function box(data: DataView, at: number): [number, number, number, number] {
  const b: [number, number, number, number] = [
    finite(data.getFloat64(at, true)),
    finite(data.getFloat64(at + 8, true)),
    finite(data.getFloat64(at + 16, true)),
    finite(data.getFloat64(at + 24, true)),
  ];
  if (b[0] > b[2] || b[1] > b[3]) throw invalid("Shapefile bounds are reversed.");
  return b;
}
/** Signed 32-bit management fields count 16-bit words, unlike geometry's little-endian fields. */
export function words(data: DataView, at: number): number {
  const n = data.getInt32(at, false);
  if (n < 0) throw invalid("Negative Shapefile word extent.");
  return n * 2;
}
/** Fails when a reserved field has a byte that is not zero. */
export function zeros(bytes: Uint8Array, label: string): void {
  if (bytes.some((n) => n !== 0)) throw unsupported(`Nonzero ${label} is outside the selected writer profile.`);
}
/** Reserve full work before callbacks or output allocation, including raw stored bytes materialized by parsing. */
export function plan(
  auth: AuthorityType,
  work: WorkType,
  source: SourceType,
  offset: number,
  length: number,
  output = 0,
): void {
  assertInteger(offset, "Shapefile offset");
  assertInteger(length, "Shapefile length");
  if (offset > source.size || length > source.size - offset) {
    throw invalid("Shapefile extent exceeds supplied component.");
  }
  charge(auth, work, "sourceBytes", length);
  charge(auth, work, "requests", Math.ceil(length / 65536));
  charge(auth, work, "decodedBytes", length);
  charge(auth, work, "outputBytes", output);
  auth.signal?.throwIfAborted();
}
/** Reads one exact extent from a component and fails on a short or non-byte result. */
async function extent(auth: AuthorityType, source: SourceType, offset: number, length: number): Promise<Uint8Array> {
  auth.signal?.throwIfAborted();
  const value = await source.read(offset, length, auth.signal ? { signal: auth.signal } : {});
  auth.signal?.throwIfAborted();
  if (!isBytes(value)) throw invalid("Shapefile source returned non-bytes.");
  const bytes = toView(value);
  if (bytes.byteLength !== length) throw invalid("Shapefile source returned an incomplete extent.");
  return bytes;
}
/** The destination is allocated only after all source/decoded/output owners admitted its complete cost. */
export async function collect(
  auth: AuthorityType,
  source: SourceType,
  offset: number,
  length: number,
): Promise<Uint8Array> {
  auth.signal?.throwIfAborted();
  const out = new Uint8Array(length);
  for (let n = 0; n < length; n += 65536) {
    const b = await extent(auth, source, offset + n, Math.min(65536, length - n));
    out.set(b, n);
  }
  auth.signal?.throwIfAborted();
  return out;
}
