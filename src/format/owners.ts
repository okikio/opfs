/** Bound, deduplicated caller ledgers for one opened reader. @module */
import type { FormatLedger } from "./budget.ts";

/**
 * Binds and deduplicates the ledgers that an opened reader charges.
 *
 * A caller ledger is bound once and kept by its original object identity, so the same ledger passed to the open call
 * and to a read is charged once, and later changes to the caller's object cannot replace the admitted methods.
 */
export class Ledgers {
  readonly #owners = new WeakMap<FormatLedger, FormatLedger>();
  readonly #lifetime: FormatLedger;

  /** @param lifetime The reader's own ledger; every combined ledger reports its totals. */
  constructor(lifetime: FormatLedger) {
    this.#lifetime = lifetime;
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

  /** Charges each distinct ledger in `owners` once and checks `signal` after each, because a ledger may abort it. */
  together(owners: readonly (FormatLedger | undefined)[], signal?: AbortSignal): FormatLedger {
    const unique = [...new Set(owners.filter((owner): owner is FormatLedger => owner !== undefined))];
    const lifetime = this.#lifetime;
    return {
      reserve(kind, count) {
        for (const owner of unique) {
          owner.reserve(kind, count);
          signal?.throwIfAborted();
        }
      },
      inspect: () => lifetime.inspect(),
    };
  }
}
