/** Work accounting for one WIM operation. @module */
import { assertAtMost, FormatBudget } from "../../format/budget.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";

/**
 * Work budget for one WIM open, read or image call.
 *
 * A read first reserves its whole payload plan, then reads. The reads must not charge the same bytes again, so the
 * budget keeps the reserved bytes and requests as credits, and its ledger takes from those credits before it charges
 * the parent ledger. Each credit is used once.
 */
export class WimBudget {
  readonly work: FormatBudget;
  readonly #reserve: (kind: keyof FormatWorkType, count: number) => void;
  #bytes = 0;
  #requests = 0;

  constructor(
    source: ByteSource,
    options: FormatLimitsType,
    signal: AbortSignal | undefined,
    reserve: (kind: keyof FormatWorkType, count: number) => void,
  ) {
    this.#reserve = reserve;
    this.work = new FormatBudget(source, {
      ...options,
      ledger: {
        reserve: (kind, count) => {
          if (kind === "sourceBytes" && this.#bytes >= count) this.#bytes -= count;
          else if (kind === "requests" && this.#requests >= count) this.#requests -= count;
          else reserve(kind, count);
        },
        inspect: () => this.work.inspect(),
      },
    }, signal);
  }

  /** Reserve a complete payload plan before allocating its result, then consume credits during collection. */
  prepare(length: number, requests = Math.ceil(length / 65536)): void {
    const bytes = Math.max(0, length - this.#bytes), count = Math.max(0, requests - this.#requests);
    assertAtMost(
      bytes,
      this.work.limits.maxSourceBytes - this.work.inspect().sourceBytes - this.#bytes,
      "WIM source bytes",
    );
    assertAtMost(count, this.work.limits.maxRequests - this.work.inspect().requests - this.#requests, "WIM requests");
    this.#reserve("sourceBytes", bytes);
    this.#bytes += bytes;
    this.#reserve("requests", count);
    this.#requests += count;
  }

  /** Reads `length` bytes at `offset` in 64 KiB requests into one buffer. */
  async collect(offset: number, length: number): Promise<Uint8Array> {
    this.prepare(length);
    const out = new Uint8Array(length);
    for (let done = 0; done < length;) {
      const part = await this.work.read(offset + done, Math.min(65536, length - done));
      out.set(part, done);
      done += part.length;
    }
    return out;
  }
}
