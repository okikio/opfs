/** The opened ARJ archive: stored-member reads and member sources. @module */
import type { ByteSource } from "../../source.ts";
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import { crc32 } from "../../hash.ts";
import type { ArjArchive, ArjEntryType, ArjMemberOptionsType, ArjReadOptionsType, ArjReadType } from "./types.ts";
import { combined } from "./ledger.ts";
import type { Ledgers } from "./ledger.ts";

/** What `openArj` hands to the archive. */
export interface ArchiveStateType {
  /** The checked source; its `read` checks the call signal first. */
  readonly source: ByteSource;
  readonly signal: AbortSignal | undefined;
  readonly ledgers: Ledgers;
  /** The archive's own lifetime ledger. */
  readonly local: FormatLedger;
  /** The bound caller open ledger. */
  readonly opening: FormatLedger | undefined;
  readonly name: string;
  readonly comment: string;
  readonly entries: readonly ArjEntryType[];
  readonly identity: string | undefined;
  readonly stability: ByteSource["stability"];
  readonly work: FormatWorkType;
}

/** The value `openArj` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements ArjArchive {
  readonly name: string;
  readonly comment: string;
  readonly entries: readonly ArjEntryType[];
  readonly work: FormatWorkType;
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    this.#state = state;
    this.name = state.name;
    this.comment = state.comment;
    this.entries = Object.freeze(state.entries);
    this.work = state.work;
  }

  async read(id: number, suppliedRead: ArjReadOptionsType = {}): Promise<ArjReadType> {
    const { source, local, opening, ledgers } = this.#state, options = { signal: this.#state.signal };
    const opts = { ...suppliedRead };
    const extraOwner = ledgers.capture(opts.ledger);
    const entry = this.#entry(id), offset = opts.offset ?? 0, length = opts.length ?? entry.size - offset;
    assertInteger(offset, "ARJ selected offset");
    assertInteger(length, "ARJ selected length");
    if (offset > entry.size || length > entry.size - offset) throw new RangeError("ARJ selection exceeds member.");
    const signal = combined(options.signal, opts.signal);
    signal?.throwIfAborted();
    const target = ledgers.together([local, opening, extraOwner], signal);
    const verify = opts.verify !== false || (offset === 0 && length === entry.size);
    const total = verify ? entry.size : length;
    const requests = total ? verify ? Math.ceil(total / 65536) : 1 : 0;
    let sourceCredit = total, requestCredit = requests;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        if (kind === "sourceBytes" && count <= sourceCredit) sourceCredit -= count;
        else if (kind === "requests" && count <= requestCredit) requestCredit -= count;
        else target.reserve(kind, count);
        signal?.throwIfAborted();
      },
      inspect: () => target.inspect(),
    };
    const work = new FormatBudget(source, { ...opts, ledger }, signal);
    if (total > work.limits.maxSourceBytes || requests > work.limits.maxRequests) {
      throw new FormatError("budget-exceeded", "ARJ selected physical work exceeds policy.");
    }
    work.decoded(total);
    work.output(length);
    target.reserve("sourceBytes", total);
    target.reserve("requests", requests);
    signal?.throwIfAborted();
    const bytes = new Uint8Array(length);
    let state = 0xffffffff;
    if (verify) {
      for (let position = 0; position < entry.size;) {
        const chunk = await work.read(entry.offset + position, Math.min(65536, entry.size - position));
        state = crc32(chunk, state);
        const from = Math.max(offset, position), end = Math.min(offset + length, position + chunk.length);
        if (end > from) bytes.set(chunk.subarray(from - position, end - position), from - offset);
        position += chunk.length;
      }
      if (((state ^ 0xffffffff) >>> 0) !== entry.crc32) {
        throw new FormatError("checksum-mismatch", "ARJ member CRC32 mismatch.");
      }
    } else if (length) bytes.set(await work.read(entry.offset + offset, length));
    signal?.throwIfAborted();
    return { bytes, integrity: verify ? "crc32-verified" : "pending", work: work.inspect() };
  }

  member(id: number, suppliedMember: ArjMemberOptionsType = {}): ByteSource {
    const { identity, stability, opening, ledgers } = this.#state,
      options = { signal: this.#state.signal },
      read = this.read.bind(this);
    const opts = { ...suppliedMember };
    const extraOwner = ledgers.capture(opts.ledger);
    const entry = this.#entry(id), signal = combined(options.signal, opts.signal);
    signal?.throwIfAborted();
    const ledger = ledgers.together(
      [createFormatLedger(opts), extraOwner === opening ? undefined : extraOwner],
      signal,
    );
    return Object.freeze({
      size: entry.size,
      ...(identity === undefined
        ? {}
        : { identity: JSON.stringify(["opfs/arj", identity, entry.headerOffset, entry.offset, entry.size]) }),
      ...(stability === undefined ? {} : { stability }),
      async read(offset: number, length: number, extra: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
        const active = combined(signal, extra.signal);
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
  #entry(id: number): ArjEntryType {
    assertInteger(id, "ARJ entry ID");
    const entry = this.entries[id];
    if (!entry) throw new RangeError("Unknown ARJ member ID.");
    if (!entry.readable) throw unsupported("Only ordinary STORED ARJ members can be read.");
    return entry;
  }
}
