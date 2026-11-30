/** One opened Cryptomator file: authenticated plaintext ranges and whole-file chunk verification. @module */
import { isBytes } from "../../bytes.ts";
import { assertExtent } from "../../source.ts";
import type { ByteSource } from "../../source.ts";
import { assertInteger } from "../../format/budget.ts";
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { CryptomatorReadOptionsType, CryptomatorReadType, CryptomatorSource } from "./types.ts";
import type { Engine } from "./engine.ts";
import { accounting, copy, fail, narrow, owner, signals } from "./work.ts";

/** What the vault hands to a plaintext source after it has authenticated the file header. */
export interface PlaintextStateType {
  readonly engine: Engine;
  /** The encrypted source: its size and its `read`, bound to the caller's source. */
  readonly source: Pick<ByteSource, "size" | "read">;
  readonly stability: NonNullable<ByteSource["stability"]>;
  readonly clearSize: number;
  readonly chunkCount: number;
  /** The file header nonce, which every chunk's additional data contains. */
  readonly nonce: Uint8Array<ArrayBuffer>;
  /** The file's content key. Cleared when the source closes. */
  readonly key: CryptoKey;
  /** The limits of the `open()` call, intersected with the vault's. */
  readonly policy: FormatLimitsType;
  /** The `open()` call's own ledger. */
  readonly ledger: FormatLedger;
  /** Bound caller ledgers of the vault and the `open()` call, by original identity. */
  readonly owners: ReadonlyMap<FormatLedger, FormatLedger>;
  /** The vault and `open()` signals. Every read also stops when they abort. */
  readonly signal: AbortSignal | undefined;
}

/**
 * The value `open()` returns.
 *
 * `readVerified`, `verify` and `[Symbol.asyncDispose]` live on the prototype. `read` is an own function, because the
 * value is also a {@link ByteSource}: other readers and callers take `read` off a byte source, and that must keep
 * working.
 */
export class Plaintext implements CryptomatorSource {
  readonly size: number;
  readonly stability: NonNullable<ByteSource["stability"]>;
  readonly profile = "cryptomator-format8-siv-gcm" as const;
  readonly header = "authenticated" as const;
  readonly originalLength = "not-authenticated" as const;
  // Ciphertext identity alone does not identify plaintext key context. Deliberately omit identity.
  readonly read: (offset: number, length: number, options?: CryptomatorReadOptionsType) => Promise<Uint8Array>;
  readonly #state: PlaintextStateType;
  #key: CryptoKey | undefined;
  #closed = false;

  constructor(state: PlaintextStateType) {
    this.#state = state;
    this.#key = state.key;
    this.size = state.clearSize;
    this.stability = state.stability;
    this.read = async (offset, length, readOptions = {}) => (await this.#read(offset, length, readOptions, true)).bytes;
  }

  readVerified(offset: number, length: number, readOptions: CryptomatorReadOptionsType = {}) {
    return this.#read(offset, length, readOptions, true);
  }

  async verify(
    suppliedVerify: CryptomatorReadOptionsType & { readonly maxCiphertextBytes: number },
  ): Promise<{
    readonly scope: "all-present-chunks-authenticated";
    readonly chunks: number;
    readonly work: FormatWorkType;
  }> {
    const verifyOptions = { ...suppliedVerify }, { source, clearSize, chunkCount, signal } = this.#state;
    assertInteger(verifyOptions.maxCiphertextBytes, "Whole-file ciphertext allowance");
    if (source.size > verifyOptions.maxCiphertextBytes) fail("limit", "Whole-file ciphertext allowance exceeded.");
    const checked = await this.#read(0, clearSize, verifyOptions, false);
    signals(signal, verifyOptions.signal)?.throwIfAborted();
    return { scope: "all-present-chunks-authenticated", chunks: chunkCount, work: checked.work };
  }

  async [Symbol.asyncDispose](): Promise<void> {
    this.#closed = true;
    await Promise.allSettled([...this.#state.engine.active]);
    this.#release();
  }

  /**
   * Marks the source closed, drops its key and frees its open-file slot. The vault registers it and calls it when the
   * vault closes. It is a private field, so it stays one stable function and callers cannot reach it.
   */
  readonly #release = (): void => {
    this.#closed = true;
    this.#key = undefined;
    this.#state.engine.releases.delete(this.#release);
  };

  /** Registers this source with the vault, so closing the vault closes it. Called once by `open()`. */
  static register(source: Plaintext): void {
    source.#state.engine.releases.add(source.#release);
  }

  /** All covering costs are known and admitted before selected output or chunk storage is allocated. */
  #read(
    offset: number,
    length: number,
    suppliedRead: CryptomatorReadOptionsType,
    keep: boolean,
  ): Promise<CryptomatorReadType> {
    const { engine, source, clearSize, nonce, policy } = this.#state;
    if (this.#closed || engine.closed) fail("closed", "The plaintext source is closed.");
    const readOptions = { ...suppliedRead }, size = source.size;
    assertExtent(clearSize, offset, length);
    const signal = signals(this.#state.signal, readOptions.signal);
    const work = accounting(narrow(policy, readOptions), this.#owners(readOptions.ledger));
    const first = length === 0 ? 0 : Math.floor(offset / 32768);
    const last = length === 0 ? -1 : Math.floor((offset + length - 1) / 32768);
    const count = last - first + 1;
    if (count > engine.limits.chunks) fail("limit", "Covering chunk limit exceeded.");
    return engine.run(async () => {
      signal?.throwIfAborted();
      const start = 68 + first * 32796, end = count ? Math.min(size, 68 + (last + 1) * 32796) : start;
      work.reserve("sourceBytes", end - start);
      work.reserve("requests", count);
      const decoded = count ? Math.min(clearSize, (last + 1) * 32768) - first * 32768 : 0;
      work.reserve("decodedBytes", decoded);
      work.reserve("outputBytes", keep ? length : 0);
      signal?.throwIfAborted();
      const native = engine.admit(count, signal);
      const out = new Uint8Array(keep ? length : 0);
      try {
        for (let index = first; index <= last; index++) {
          signal?.throwIfAborted();
          const at = 68 + index * 32796, cipherLength = Math.min(32796, size - at);
          const ciphertext = await extent(source, at, cipherLength, signal);
          const aad = new Uint8Array(20);
          new DataView(aad.buffer).setBigUint64(0, BigInt(index));
          aad.set(nonce, 8);
          const plaintext = await engine.decryptGcm(
            this.#key!,
            ciphertext.slice(0, 12),
            ciphertext.slice(12),
            native,
            aad,
          );
          try {
            if (keep) {
              const from = Math.max(offset, index * 32768),
                to = Math.min(offset + length, index * 32768 + plaintext.length);
              out.set(plaintext.subarray(from - index * 32768, to - index * 32768), from - offset);
            }
          } finally {
            plaintext.fill(0);
          }
        }
        signal?.throwIfAborted();
        return {
          bytes: out,
          scope: "covering-chunks-authenticated" as const,
          firstChunk: first,
          chunks: count,
          work: work.inspect(),
        };
      } catch (error) {
        out.fill(0);
        throw error;
      }
    });
  }

  /** The ledgers of one read: the vault root, the `open()` ledger, then each distinct caller owner. */
  #owners(ledger?: FormatLedger): FormatLedger[] {
    const { engine, owners, ledger: own } = this.#state;
    const list = new Map(owners);
    if (ledger && !list.has(ledger)) list.set(ledger, owner(ledger)!);
    return [engine.root, own, ...list.values()];
  }
}

/** The source may lend scratch bytes: make an owned copy before another callback can reuse it. */
export async function extent(
  source: Pick<ByteSource, "read">,
  offset: number,
  length: number,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  signal?.throwIfAborted();
  const value = await source.read(offset, length, signal ? { signal } : {});
  signal?.throwIfAborted();
  if (!isBytes(value) || value.byteLength !== length) {
    fail("format", "Encrypted source returned an incomplete byte extent.");
  }
  return copy(value);
}
