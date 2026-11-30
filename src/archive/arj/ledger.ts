/** Ledger owners for one ARJ archive. @module */
import type { FormatLedger } from "../../format/budget.ts";

/**
 * Binds and deduplicates the ledgers that an archive charges.
 *
 * A caller ledger is bound once and kept by its original object identity, so the same ledger passed to the open call
 * and to a read is charged once, and later changes to the caller's object cannot replace the accounting methods that
 * were admitted.
 */
export class Ledgers {
  readonly #owners = new WeakMap<FormatLedger, FormatLedger>();
  readonly #local: FormatLedger;

  /** @param local The archive's own ledger; every combined ledger reports its totals. */
  constructor(local: FormatLedger) {
    this.#local = local;
  }

  /** Returns the bound copy of `owner`, made on first use. */
  capture(owner: FormatLedger | undefined): FormatLedger | undefined {
    if (!owner) return undefined;
    let saved = this.#owners.get(owner);
    if (!saved) {
      saved = { reserve: owner.reserve.bind(owner), inspect: owner.inspect.bind(owner) };
      this.#owners.set(owner, saved);
    }
    return saved;
  }

  /** Charges each distinct ledger in `values` once, then checks `signal`, because a ledger may abort it. */
  together(values: readonly (FormatLedger | undefined)[], signal?: AbortSignal): FormatLedger {
    const unique = [...new Set(values.filter((value): value is FormatLedger => value !== undefined))];
    const local = this.#local;
    return {
      reserve(kind, count) {
        for (const owner of unique) owner.reserve(kind, count);
        signal?.throwIfAborted();
      },
      inspect: () => local.inspect(),
    };
  }
}

/** Combines two optional signals into one that aborts when either aborts. */
export function combined(left: AbortSignal | undefined, right: AbortSignal | undefined): AbortSignal | undefined {
  return left && right ? AbortSignal.any([left, right]) : left ?? right;
}
