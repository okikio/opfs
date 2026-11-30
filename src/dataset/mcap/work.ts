/** Work counters, budget owners and checked source reads that the MCAP open call and the recording share. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import { isBytes, toView } from "../../bytes.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import { crc32 } from "../../hash.ts";
import type { McapAttachmentType, McapCallOptionsType, McapIntegrityType } from "./types.ts";

/** One owner of a read: its ledger and its limits. */
export interface OwnerType {
  readonly identity: FormatLedger;
  readonly reserve: FormatLedger["reserve"];
}
/** The limits of one read and of each parent read that composes it. */
export interface AuthorityType {
  readonly owners: readonly OwnerType[];
  readonly signal: AbortSignal | undefined;
}
/** The work counters that the reader changes. */
export interface WorkType {
  sourceBytes: number;
  requests: number;
  decodedBytes: number;
  outputBytes: number;
  metadataBytes: number;
  records: number;
}
/** One CRC unit: a byte range and its expected CRC. */
export interface UnitType {
  offset: number;
  length: number;
  crc: number;
}
/** An attachment with the location of its data and CRC. */
export interface AttachmentType extends McapAttachmentType {
  offset: number;
  unit: UnitType;
}
/** Message index columns, as typed arrays. */
export interface ColumnsType {
  offset: Float64Array;
  size: Float64Array;
  channel: Uint32Array;
  sequence: Uint32Array;
  log: BigUint64Array;
  publish: BigUint64Array;
  chunk: Int32Array;
}
/** The borrowed source as the open call captured it. */
export interface SourceStateType {
  readonly size: number;
  /** The caller's `read`, bound to the caller's source. */
  readonly read: ByteSource["read"];
  /** The largest CRC unit that one check may read. */
  readonly verify: number;
}

/** Returns work counters with every count at zero. */
export function fresh(): WorkType {
  return { sourceBytes: 0, requests: 0, decodedBytes: 0, outputBytes: 0, metadataBytes: 0, records: 0 };
}
/** Converts a 64-bit value to a number and fails when it is not a safe integer. */
export function safe(n: bigint): number {
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) throw unsupported("MCAP extent exceeds exact JavaScript addressing.");
  return Number(n);
}
/** True when two byte arrays are equal. */
export function same(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((n, i) => n === b[i]);
}
/** Combines two optional signals into one that aborts when either aborts. */
function signals(a: AbortSignal | undefined, b: AbortSignal | undefined): AbortSignal | undefined {
  return a && b && a !== b ? AbortSignal.any([a, b]) : a ?? b;
}
/** Snapshot borrowed ledger methods and preserve every distinct ancestor, including local lifetime policy. */
export function authority(options: McapCallOptionsType, parent?: AuthorityType): AuthorityType {
  const owners = [...(parent?.owners ?? [])];
  for (const ledger of [createFormatLedger(options), ...(options.ledger ? [options.ledger] : [])]) {
    if (owners.some((o) => o.identity === ledger)) continue;
    const { reserve, inspect } = ledger;
    if (typeof reserve !== "function" || typeof inspect !== "function") {
      throw new TypeError("MCAP ledger requires reserve and inspect.");
    }
    owners.push({ identity: ledger, reserve: reserve.bind(ledger) });
  }
  assertAtMost(owners.length, 16, "MCAP inherited budget owners");
  return { owners, signal: signals(parent?.signal, options.signal) };
}
/** Charges work to the counters and to each ledger of the read. */
export function charge(auth: AuthorityType, work: WorkType, kind: keyof FormatWorkType, n: number): void {
  assertInteger(n, "MCAP work");
  auth.signal?.throwIfAborted();
  for (const owner of auth.owners) {
    owner.reserve(kind, n);
    auth.signal?.throwIfAborted();
  }
  work[kind] += n;
}

/** Source counts are reserved before callbacks; copied bytes cannot change during a later await. */
export async function fetch(
  source: SourceStateType,
  auth: AuthorityType,
  work: WorkType,
  offset: number,
  length: number,
  paid = false,
): Promise<Uint8Array> {
  assertInteger(offset, "MCAP offset");
  assertInteger(length, "MCAP length");
  auth.signal?.throwIfAborted();
  if (offset > source.size || length > source.size - offset) throw invalid("MCAP extent exceeds source.");
  if (!length) return new Uint8Array();
  if (!paid) {
    charge(auth, work, "sourceBytes", length);
    charge(auth, work, "requests", 1);
    charge(auth, work, "decodedBytes", length);
  }
  const value = await source.read(offset, length, auth.signal ? { signal: auth.signal } : {});
  auth.signal?.throwIfAborted();
  if (!isBytes(value)) throw invalid("MCAP source returned a non-byte extent.");
  const bytes = toView(value);
  if (bytes.byteLength !== length) throw invalid("MCAP source returned an incomplete extent.");
  return new Uint8Array(bytes);
}

/** Reserve full verification I/O before allocating its bounded scratch or selected result. */
export function reserve(source: SourceStateType, auth: AuthorityType, work: WorkType, offset: number, length: number) {
  if (offset > source.size || length > source.size - offset) throw invalid("MCAP check extent exceeds source.");
  assertAtMost(length, source.verify, "MCAP whole CRC unit");
  charge(auth, work, "sourceBytes", length);
  charge(auth, work, "requests", Math.ceil(length / 65536));
  charge(auth, work, "decodedBytes", length);
}

/** Reads a CRC unit in 64 KiB parts and compares its CRC-32. A zero CRC means the writer did not record one. */
export async function check(
  source: SourceStateType,
  auth: AuthorityType,
  work: WorkType,
  unit: UnitType,
  scope: McapIntegrityType["scope"],
  id?: number,
  paid = false,
): Promise<McapIntegrityType> {
  const result = { scope, ...(id === undefined ? {} : { id }) };
  auth.signal?.throwIfAborted();
  if (!unit.crc) return { ...result, status: "not-provided" };
  if (!paid) reserve(source, auth, work, unit.offset, unit.length);
  let state = 0xffffffff;
  for (let n = 0; n < unit.length; n += 65536) {
    state = crc32(await fetch(source, auth, work, unit.offset + n, Math.min(65536, unit.length - n), true), state);
    auth.signal?.throwIfAborted();
  }
  if (((state ^ 0xffffffff) >>> 0) !== unit.crc) {
    throw new FormatError("checksum-mismatch", `MCAP ${scope} CRC mismatch.`);
  }
  return { ...result, status: "verified" };
}
