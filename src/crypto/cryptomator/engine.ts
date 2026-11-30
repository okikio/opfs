/** Native keys, call allowances, concurrency and SIV/GCM primitives that one Cryptomator vault and its files share. @module */
import type { FormatLedger } from "../../format/budget.ts";
import { copy, CryptomatorError, double, fail, owner, xor } from "./work.ts";
import type { AccountingType, DispatchType } from "./work.ts";

/** The caller's SubtleCrypto methods that the vault uses, each bound to the caller's object once. */
export interface CryptoType {
  readonly importKey: SubtleCrypto["importKey"];
  readonly decrypt: SubtleCrypto["decrypt"];
  readonly encrypt: SubtleCrypto["encrypt"];
  readonly sign: SubtleCrypto["sign"];
  readonly verify: SubtleCrypto["verify"];
  readonly generateKey: SubtleCrypto["generateKey"];
}

/** The nonextractable native keys of an open vault. The fields are cleared when the vault closes. */
export interface KeysType {
  gcm: CryptoKey | undefined;
  cbc: CryptoKey | undefined;
  ctr: CryptoKey | undefined;
  equality: CryptoKey | undefined;
}

/** The limits that later operations still enforce. */
export interface EngineLimitsType {
  readonly calls: number;
  readonly concurrent: number;
  readonly files: number;
  readonly chunks: number;
  readonly name: number;
}

/**
 * The mutable state of one open vault.
 *
 * The vault and every plaintext source it opens share one engine, so one native call allowance, one concurrency limit
 * and one open-file limit cover all of them, and closing the vault closes every source. The engine is internal; the
 * public objects keep it in private fields.
 */
export class Engine {
  readonly crypto: CryptoType;
  readonly keys: KeysType = { gcm: undefined, cbc: undefined, ctr: undefined, equality: undefined };
  readonly limits: EngineLimitsType;
  /** The vault's own lifetime ledger. */
  readonly root: FormatLedger;
  /** Bound caller ledgers by their original identity. */
  readonly owners: ReadonlyMap<FormatLedger, FormatLedger>;
  /** Operations that are still running. Closing waits for them. */
  readonly active = new Set<Promise<unknown>>();
  /** Release functions of open plaintext sources, plus pending slots of opens in progress. */
  readonly releases = new Set<() => void>();
  closed = false;
  #calls = 0;

  constructor(crypto: CryptoType, limits: EngineLimitsType, root: FormatLedger, opening: FormatLedger | undefined) {
    this.crypto = crypto;
    this.limits = limits;
    this.root = root;
    const owners = new Map<FormatLedger, FormatLedger>();
    if (opening) owners.set(opening, owner(opening)!);
    this.owners = owners;
  }

  /** The ledgers of an operation: the root, every open-call owner, then `extra` when it is a new ledger. */
  inherited(extra?: FormatLedger): FormatLedger[] {
    const owners = new Map(this.owners);
    if (extra && !owners.has(extra)) owners.set(extra, owner(extra)!);
    return [this.root, ...owners.values()];
  }

  /** Reserve the complete known call graph before effects; unused credits are not refunded. */
  admit(count: number, signal?: AbortSignal): DispatchType {
    signal?.throwIfAborted();
    if (count > this.limits.calls - this.#calls) fail("limit", "Native call allowance exhausted.");
    this.#calls += count;
    let remaining = count;
    return async <T>(task: () => Promise<T>): Promise<T> => {
      signal?.throwIfAborted();
      if (remaining === 0) fail("limit", "Operation native call credits exhausted.");
      remaining--;
      const result = await task();
      signal?.throwIfAborted();
      return result;
    };
  }

  /** Register before foreign callbacks can run. There is no waiting-operation queue. */
  run<T>(task: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new CryptomatorError("closed", "The vault capability is closed."));
    if (this.active.size >= this.limits.concurrent) {
      return Promise.reject(new CryptomatorError("limit", "Concurrent operation allowance exhausted."));
    }
    const active = this.active, pending = Promise.resolve().then(task);
    active.add(pending);
    void pending.then(() => active.delete(pending), () => active.delete(pending));
    return pending;
  }

  /** Native CBC adds a padding block. Select the requested non-padding block explicitly. */
  async cmac(
    message: Uint8Array,
    work: AccountingType,
    native: DispatchType,
    signal?: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const { crypto, keys } = this;
    work.reserve("decodedBytes", 32);
    signal?.throwIfAborted();
    const zero = new Uint8Array(16);
    const initial = new Uint8Array(
      await native(() => crypto.encrypt({ name: "AES-CBC", iv: zero }, keys.cbc!, zero)),
    );
    const k1 = double(initial.subarray(0, 16)), k2 = double(k1);
    const full = message.length > 0 && message.length % 16 === 0;
    const length = Math.max(16, Math.ceil(message.length / 16) * 16);
    work.reserve("decodedBytes", length + 16);
    signal?.throwIfAborted();
    const input = new Uint8Array(length);
    input.set(message);
    if (!full) input[message.length] = 0x80;
    xor(input, full ? k1 : k2, length - 16);
    try {
      const result = new Uint8Array(
        await native(() => crypto.encrypt({ name: "AES-CBC", iv: zero }, keys.cbc!, input)),
      );
      try {
        return result.slice(length - 16, length);
      } finally {
        result.fill(0);
      }
    } finally {
      input.fill(0);
      initial.fill(0);
      k1.fill(0);
      k2.fill(0);
    }
  }

  /** One AD item, including an empty root ID, is mandatory for a filename. */
  async s2v(
    message: Uint8Array,
    directory: Uint8Array,
    work: AccountingType,
    native: DispatchType,
    signal?: AbortSignal,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const first = await this.cmac(new Uint8Array(16), work, native, signal);
    const d = double(first);
    first.fill(0);
    const ad = await this.cmac(directory, work, native, signal);
    xor(d, ad);
    ad.fill(0);
    const input = message.length >= 16 ? copy(message) : new Uint8Array(16);
    if (message.length >= 16) xor(input, d, input.length - 16);
    else {
      input.set(message);
      input[message.length] = 0x80;
      const next = double(d);
      xor(input, next);
      next.fill(0);
    }
    try {
      return await this.cmac(input, work, native, signal);
    } finally {
      input.fill(0);
      d.fill(0);
    }
  }

  /** Native GCM failures are authentication failures; admission/abort failures retain their identity. */
  async decryptGcm(
    key: CryptoKey,
    nonce: Uint8Array<ArrayBuffer>,
    body: Uint8Array<ArrayBuffer>,
    native: DispatchType,
    additionalData?: Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array<ArrayBuffer>> {
    const crypto = this.crypto;
    const result = await native(async () => {
      try {
        return await crypto.decrypt(
          { name: "AES-GCM", iv: nonce, ...(additionalData ? { additionalData } : {}), tagLength: 128 },
          key,
          body,
        );
      } catch (cause) {
        if (typeof cause === "object" && cause !== null && "name" in cause && cause.name === "OperationError") {
          throw new CryptomatorError("authentication", "GCM authentication failed.", { cause });
        }
        throw cause;
      }
    });
    return new Uint8Array(result);
  }

  /** Closes the vault: waits for running operations, closes every plaintext source and drops the native keys. */
  async close(): Promise<void> {
    this.closed = true;
    await Promise.allSettled([...this.active]);
    for (const release of this.releases) release();
    const keys = this.keys;
    keys.gcm = undefined;
    keys.cbc = undefined;
    keys.ctr = undefined;
    keys.equality = undefined;
  }
}
