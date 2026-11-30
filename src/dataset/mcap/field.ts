/**
 * Parse-time context and field cursor for MCAP records.
 *
 * `openMcap` reads every record field through a `Field` cursor. The cursor stays inside its record, and it never
 * treats a length prefix as permission to allocate unbounded metadata: each retained byte is charged to the open
 * ledger first.
 *
 * @module
 */
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import { fetch, safe } from "./work.ts";
import type { AuthorityType, SourceStateType, WorkType } from "./work.ts";

/** Resolved open limits. Each one is the caller's value, the default, or an error past the hard maximum. */
export interface PolicyType {
  messages: number;
  records: number;
  metadata: number;
  schema: number;
  string: number;
  map: number;
  chunk: number;
  verify: number;
  read: number;
}

/** The source, ledgers, counters and limits of one `openMcap` call. */
export class Context {
  /** The source the open call reads. */
  readonly source: SourceStateType;
  /** The ledgers and signal of the open call. */
  readonly opening: AuthorityType;
  /** The work counters of the open call. */
  readonly opened: WorkType;
  /** The resolved limits. */
  readonly policy: PolicyType;
  /** A strict UTF-8 decoder. Invalid text is an error, not a replacement character. */
  readonly text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

  constructor(source: SourceStateType, opening: AuthorityType, opened: WorkType, policy: PolicyType) {
    this.source = source;
    this.opening = opening;
    this.opened = opened;
    this.policy = policy;
  }

  /** Read an extent for the open call and charge the open call's owners. */
  load(offset: number, length: number): Promise<Uint8Array> {
    return fetch(this.source, this.opening, this.opened, offset, length);
  }

  /** Charge `n` retained metadata bytes. Throws a budget error when the limit would pass. */
  metadata(n: number): void {
    assertInteger(n, "MCAP metadata");
    assertAtMost(n, this.policy.metadata - this.opened.metadataBytes, "MCAP retained metadata");
    this.opened.metadataBytes += n;
  }

  /** A cursor over the record body `[offset, end)`. */
  field(offset: number, end: number): Field {
    return new Field(this, offset, end);
  }
}

/** A forward cursor over the fields of one record body. Reads past the end of the body are errors. */
export class Field {
  readonly #context: Context;
  readonly #end: number;
  #at: number;

  constructor(context: Context, offset: number, end: number) {
    this.#context = context;
    this.#at = offset;
    this.#end = end;
  }

  /** The offset of the next unread byte. */
  position(): number {
    return this.#at;
  }

  /** Read `n` bytes. With `retain`, charge them as metadata before the read. */
  async bytes(n: number, retain = false): Promise<Uint8Array> {
    assertInteger(n, "MCAP field length");
    if (n > this.#end - this.#at) throw invalid("MCAP field exceeds record.");
    if (retain) this.#context.metadata(n);
    const result = await this.#context.load(this.#at, n);
    this.#at += n;
    return result;
  }

  /** Read one little-endian unsigned integer of `n` bytes. 8-byte values must be safe integers. */
  async number(n: 2 | 4 | 8): Promise<number> {
    const b = await this.bytes(n);
    return n === 8
      ? safe(createView(b).getBigUint64(0, true))
      : n === 4
      ? createView(b).getUint32(0, true)
      : createView(b).getUint16(0, true);
  }

  /** Read a length-prefixed UTF-8 string. */
  async string(): Promise<string> {
    const n = await this.number(4);
    assertAtMost(n, this.#context.policy.string, "MCAP UTF8 field");
    this.#context.metadata(n);
    const b = await this.bytes(n, true);
    try {
      return this.#context.text.decode(b);
    } catch {
      throw invalid("MCAP field is not valid UTF8.");
    }
  }

  /** Read a length-prefixed string map. Duplicate keys are an error, because their meaning is ambiguous. */
  async map(): Promise<Readonly<Record<string, string>>> {
    const n = await this.number(4);
    if (n > this.#end - this.#at) throw invalid("MCAP map exceeds record.");
    const stop = this.#at + n, nested = this.#context.field(this.#at, stop);
    const result: Record<string, string> = Object.create(null);
    let count = 0;
    while (nested.position() < stop) {
      assertAtMost(++count, this.#context.policy.map, "MCAP map entries");
      const key = await nested.string(), value = await nested.string();
      if (Object.hasOwn(result, key)) throw unsupported("MCAP duplicate map keys are ambiguous in this profile.");
      this.#context.metadata(32);
      result[key] = value;
    }
    this.#at = stop;
    return Object.freeze(result);
  }

  /** Read and retain the rest of the record body. */
  async tail(): Promise<Uint8Array> {
    return await this.bytes(this.#end - this.#at, true);
  }
}
