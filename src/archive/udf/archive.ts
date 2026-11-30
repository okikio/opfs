/** The opened UDF archive: file reads and member sources. @module */
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { unsupported } from "../../format/error.ts";
import type { UdfArchive, UdfEntryType, UdfMemberOptionsType, UdfReadOptionsType, UdfReadType } from "./types.ts";
import { admission, copy, signals } from "./parse.ts";
import type { VolumeType } from "./volume.ts";

/** What `openUdf` hands to the archive. */
export interface ArchiveStateType {
  /** The caller's source with `read` bound to it. Identity and stability are copied when the archive opens. */
  readonly snapshot: ByteSource;
  readonly signal: AbortSignal | undefined;
  /** Charges the archive's own ledger and the caller's open ledger. Every read charges it. */
  readonly lifetime: FormatLedger;
  /** The caller's open ledger. A call ledger that is the same object is not charged twice. */
  readonly opening: FormatLedger | undefined;
  readonly volume: VolumeType;
  readonly entries: readonly UdfEntryType[];
  readonly work: FormatWorkType;
}

/** The value `openUdf` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements UdfArchive {
  readonly revision = "1.02";
  readonly partition: UdfArchive["partition"];
  readonly entries: readonly UdfEntryType[];
  readonly metadata = "descriptor-crc16-verified";
  readonly work: FormatWorkType;
  readonly source: UdfArchive["source"];
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    const { identity, stability } = state.snapshot;
    this.#state = state;
    this.partition = Object.freeze({
      number: state.volume.number,
      offset: state.volume.offset,
      length: state.volume.length,
    });
    this.entries = Object.freeze(state.entries);
    this.work = state.work;
    this.source = Object.freeze({
      ...(identity === undefined ? {} : { identity }),
      stability: stability ?? "unverified",
    });
  }

  async read(id: number, supplied: UdfReadOptionsType = {}): Promise<UdfReadType> {
    const opts = { ...supplied };
    const entry = this.#selected(id);
    const offset = opts.offset ?? 0;
    const length = opts.length ?? entry.size - offset;
    assertInteger(offset, "UDF member offset");
    assertInteger(length, "UDF member length");
    if (offset > entry.size || length > entry.size - offset) {
      throw new RangeError("UDF selected interval exceeds the file.");
    }
    const { lifetime, opening, snapshot } = this.#state;
    const signal = signals(this.#state.signal, opts.signal);
    const extra = opts.ledger;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        lifetime.reserve(kind, count);
        if (extra && extra !== opening) extra.reserve(kind, count);
      },
      inspect: () => lifetime.inspect(),
    };
    const admitted = admission(ledger);
    const budget = new FormatBudget(snapshot, { ...opts, ledger: admitted.ledger }, signal);
    budget.output(length);
    signal?.throwIfAborted();
    const bytes = await copy(entry, offset, length, budget, admitted, signal);
    signal?.throwIfAborted();
    return { bytes, integrity: "none", work: budget.inspect() };
  }

  member(id: number, supplied: UdfMemberOptionsType = {}): ByteSource {
    const entry = this.#selected(id);
    const opts = { ...supplied };
    const signal = signals(this.#state.signal, opts.signal);
    signal?.throwIfAborted();
    const local = createFormatLedger(opts);
    const extra = opts.ledger, opening = this.#state.opening;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        local.reserve(kind, count);
        if (extra && extra !== opening) extra.reserve(kind, count);
      },
      inspect: () => local.inspect(),
    };
    const { identity, stability } = this.#state.snapshot, read = this.read.bind(this);
    return Object.freeze({
      size: entry.size,
      ...(identity === undefined ? {} : { identity: `udf:${identity.length}:${identity}:icb:${entry.icb}` }),
      ...(stability === undefined ? {} : { stability }),
      async read(offset: number, length: number, request?: { signal?: AbortSignal }): Promise<Uint8Array> {
        const active = signals(signal, request?.signal);
        return (await read(id, {
          ...opts,
          offset,
          length,
          ledger,
          ...(active === undefined ? {} : { signal: active }),
        })).bytes;
      },
    });
  }

  /** Returns entry `id` if it is a regular file. */
  #selected(id: number): UdfEntryType {
    assertInteger(id, "UDF entry ID");
    const entry = this.entries[id];
    if (!entry) throw new RangeError("Unknown UDF entry ID.");
    if (entry.kind !== "file") throw unsupported("UDF payload reads require a regular file.");
    return entry;
  }
}
