/** The opened LHA archive: stored-member reads and member sources. @module */
import type { ByteSource } from "../../source.ts";
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { LhaArchive, LhaEntryType, LhaMemberOptionsType, LhaReadOptionsType, LhaReadType } from "./types.ts";
import { crc16, signalOf, together } from "./parse.ts";

/** What `openLha` hands to the archive. */
export interface ArchiveStateType {
  /** The caller's source with `read` bound to it. */
  readonly source: ByteSource;
  /** Open signal and open ledger. A read signal can add cancellation but cannot replace the open signal. */
  readonly options: { readonly signal?: AbortSignal; readonly ledger?: FormatLedger };
  /** The archive's own lifetime ledger; every read charges it. */
  readonly local: FormatLedger;
  readonly entries: readonly LhaEntryType[];
  readonly identity: string | undefined;
  readonly stability: ByteSource["stability"];
  readonly work: FormatWorkType;
}

/** The value `openLha` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements LhaArchive {
  readonly entries: readonly LhaEntryType[];
  readonly work: FormatWorkType;
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    this.#state = state;
    this.entries = Object.freeze(state.entries);
    this.work = state.work;
  }

  async read(id: number, suppliedRead: LhaReadOptionsType = {}): Promise<LhaReadType> {
    const { source, local, options } = this.#state;
    const opts = { ...suppliedRead };
    const entry = this.#entry(id);
    const offset = opts.offset ?? 0;
    const length = opts.length ?? entry.size - offset;
    assertInteger(offset, "LHA selected offset");
    assertInteger(length, "LHA selected length");
    if (offset > entry.size || length > entry.size - offset) throw new RangeError("LHA selection exceeds member.");
    const signal = signalOf(options.signal, opts.signal);
    signal?.throwIfAborted();
    const target = together([local, options.ledger, opts.ledger]);
    const verify = opts.verify !== false || (offset === 0 && length === entry.size);
    const total = verify ? entry.size : length;
    const requests = total ? verify ? Math.ceil(total / 65536) : 1 : 0;
    // Physical costs are known before selected allocation. Actual reads consume
    // these credits, so one operation never charges source/request work twice.
    let sourceCredit = total;
    let requestCredit = requests;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        if (kind === "sourceBytes" && count <= sourceCredit) sourceCredit -= count;
        else if (kind === "requests" && count <= requestCredit) requestCredit -= count;
        else target.reserve(kind, count);
      },
      inspect: () => target.inspect(),
    };
    const work = new FormatBudget(source, { ...opts, ledger }, signal);
    if (total > work.limits.maxSourceBytes || requests > work.limits.maxRequests) {
      throw new FormatError("budget-exceeded", "LHA selected physical work exceeds policy.");
    }
    work.decoded(total);
    work.output(length);
    target.reserve("sourceBytes", total);
    target.reserve("requests", requests);
    const bytes = new Uint8Array(length);
    let state = 0;
    if (verify) {
      for (let position = 0; position < entry.size;) {
        const chunk = await work.read(entry.offset + position, Math.min(65536, entry.size - position));
        state = crc16(chunk, state);
        const from = Math.max(offset, position);
        const end = Math.min(offset + length, position + chunk.length);
        if (end > from) bytes.set(chunk.subarray(from - position, end - position), from - offset);
        position += chunk.length;
      }
      if (state !== entry.crc16) throw new FormatError("checksum-mismatch", "LHA member CRC16 mismatch.");
    } else if (length) bytes.set(await work.read(entry.offset + offset, length));
    signal?.throwIfAborted();
    return { bytes, integrity: verify ? "crc16-verified" : "pending", work: work.inspect() };
  }

  member(id: number, suppliedMember: LhaMemberOptionsType = {}): ByteSource {
    const { identity, stability, options } = this.#state, read = this.read.bind(this);
    const entry = this.#entry(id);
    const opts = { ...suppliedMember };
    const memberLedger = createFormatLedger(opts);
    const ledger = together([memberLedger, opts.ledger === options.ledger ? undefined : opts.ledger]);
    const signal = signalOf(options.signal, opts.signal);
    return Object.freeze({
      size: entry.size,
      ...(identity === undefined
        ? {}
        : { identity: JSON.stringify(["opfs/lha", identity, entry.headerOffset, entry.offset, entry.size]) }),
      ...(stability === undefined ? {} : { stability }),
      async read(offset: number, length: number, extra: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
        const active = signalOf(signal, extra.signal);
        return (await read(id, {
          ...opts,
          ledger,
          offset,
          length,
          verify: false,
          ...(active === undefined ? {} : { signal: active }),
        })).bytes;
      },
    });
  }

  /** Returns member `id` if it is an ordinary stored member. */
  #entry(id: number): LhaEntryType {
    assertInteger(id, "LHA entry ID");
    const entry = this.entries[id];
    if (!entry) throw new RangeError("Unknown LHA member ID.");
    if (!entry.readable) throw unsupported("Only ordinary -lh0- stored LHA members can be read.");
    return entry;
  }
}
