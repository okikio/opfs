/** Budget owners, work counters and byte helpers that the HDF5 open call, the file and its datasets share. @module */
import { assertAtMost, assertInteger, createFormatLedger, toSafeInteger } from "../../format/budget.ts";
import { invalid } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { Hdf5CallOptionsType } from "./types.ts";
/** Combines optional signals into one that aborts when any of them aborts. */
export function combined(...items: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const list = [...new Set(items.filter((s): s is AbortSignal => s !== undefined))];
  return list.length === 0 ? undefined : list.length === 1 ? list[0] : AbortSignal.any(list);
}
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
/** Bind each newly admitted capability once while deduplicating its actual identity across ancestors. */
export function authority(options: Hdf5CallOptionsType, parent?: AuthorityType): AuthorityType {
  const owners = [...(parent?.owners ?? [])];
  for (const ledger of [createFormatLedger(options), ...(options.ledger ? [options.ledger] : [])]) {
    if (!owners.some((owner) => owner.identity === ledger)) {
      const reserve = ledger.reserve, inspect = ledger.inspect;
      if (typeof reserve !== "function" || typeof inspect !== "function") {
        throw new TypeError("HDF5 ledger requires reserve and inspect.");
      }
      owners.push({ identity: ledger, reserve: reserve.bind(ledger) });
    }
  }
  assertAtMost(owners.length, 16, "HDF5 inherited ledger owners");
  return { owners, signal: combined(parent?.signal, options.signal) };
}
/** The work counters that the reader changes. */
export interface WorkType {
  sourceBytes: number;
  requests: number;
  decodedBytes: number;
  outputBytes: number;
  metadataBytes: number;
  nodes: number;
  messages: number;
  links: number;
}
/** Returns work counters with every count at zero. */
export function fresh(): WorkType {
  return {
    sourceBytes: 0,
    requests: 0,
    decodedBytes: 0,
    outputBytes: 0,
    metadataBytes: 0,
    nodes: 0,
    messages: 0,
    links: 0,
  };
}
/** Charges work to the counters and to each ledger of the read. */
export function charge(auth: AuthorityType, work: WorkType, kind: keyof FormatWorkType, count: number): void {
  assertInteger(count, "HDF5 work");
  for (const owner of auth.owners) owner.reserve(kind, count);
  work[kind] += count;
}
/** Fails when a reserved field has a byte that is not zero. */
export function zero(bytes: Uint8Array, label: string): void {
  if (bytes.some((byte) => byte !== 0)) throw invalid(`Nonzero ${label} reserved bytes.`);
}
/** True when the bytes start with the ASCII signature. */
export function signature(bytes: Uint8Array, text: string): boolean {
  return bytes.length >= text.length && [...text].every((c, i) => bytes[i] === c.charCodeAt(0));
}
/** The undefined address: all 64 bits set. */
export const missing = 0xffffffffffffffffn;
/** A physical address may be undefined; lengths never silently inherit that meaning. */
export function address(data: DataView, at: number): number | undefined {
  const n = data.getBigUint64(at, true);
  return n === missing ? undefined : toSafeInteger(n, "HDF5 address");
}
/** Reads an address that must be defined. */
export function required(data: DataView, at: number): number {
  const n = address(data, at);
  if (n === undefined) throw invalid("HDF5 required address is undefined.");
  return n;
}
/** Compares two byte arrays in byte order. */
export function compare(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}
