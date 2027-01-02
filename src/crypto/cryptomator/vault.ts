/** The opened Cryptomator vault: authenticated filename decryption and plaintext file sources. @module */
import { assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type {
  CryptomatorOpenOptionsType,
  CryptomatorOptionsType,
  CryptomatorReadOptionsType,
  CryptomatorSource,
  CryptomatorVault,
  CryptomatorWriteOptionsType,
} from "./types.ts";
import type { Engine } from "./engine.ts";
import { extent, Plaintext } from "./plain.ts";
import { encryptContents } from "./write.ts";
import { accounting, copy, fail, narrow, owner, signals, unbase64 } from "./work.ts";

/** The value `openCryptomator` returns. Methods live on the prototype and state is in private fields. */
export class Vault implements CryptomatorVault {
  readonly format = 8 as const;
  readonly cipherCombo = "SIV_GCM" as const;
  readonly shorteningThreshold: number;
  readonly #engine: Engine;
  readonly #options: CryptomatorOptionsType;

  constructor(engine: Engine, options: CryptomatorOptionsType, threshold: number) {
    this.#engine = engine;
    this.#options = options;
    this.shorteningThreshold = threshold;
  }

  async decryptName(
    name: string,
    parentDirectoryId: string,
    suppliedRead: CryptomatorReadOptionsType = {},
  ): Promise<{
    readonly name: string;
    readonly scope: "name-and-parent-authenticated";
    readonly work: FormatWorkType;
  }> {
    const engine = this.#engine, options = this.#options, { crypto, keys } = engine;
    const threshold = this.shorteningThreshold;
    if (engine.closed) fail("closed", "The vault capability is closed.");
    const opts = { ...suppliedRead };
    const signal = signals(options.signal, opts.signal);
    signal?.throwIfAborted();
    const work = accounting(narrow(options, opts), engine.inherited(opts.ledger));
    if (
      typeof name !== "string" || name.length > engine.limits.name || name.length > threshold || !name.endsWith(".c9r")
    ) {
      fail("profile", "Expected one bounded ordinary .c9r name.");
    }
    if (
      typeof parentDirectoryId !== "string" || parentDirectoryId.length > 36 ||
      !/^[\x20-\x7e]*$/.test(parentDirectoryId)
    ) fail("profile", "Expected an ASCII directory ID of at most 36 bytes.");
    const ciphertext = unbase64(name.slice(0, -4), true);
    if (ciphertext.length <= 16) fail("format", "An encrypted filename must contain a nonempty name.");
    const directory = new TextEncoder().encode(parentDirectoryId);
    return engine.run(async () => {
      signal?.throwIfAborted();
      const size = ciphertext.length - 16;
      work.reserve("outputBytes", size);
      work.reserve("decodedBytes", size);
      signal?.throwIfAborted();
      const native = engine.admit(9, signal);
      const tag = ciphertext.slice(0, 16), counter = copy(tag);
      counter[8] = counter[8]! & 0x7f;
      counter[12] = counter[12]! & 0x7f;
      let plain: Uint8Array<ArrayBuffer> | undefined, recomputed: Uint8Array<ArrayBuffer> | undefined;
      try {
        plain = new Uint8Array(
          await native(() =>
            crypto.decrypt({ name: "AES-CTR", counter, length: 128 }, keys.ctr!, ciphertext.subarray(16))
          ),
        );
        recomputed = await engine.s2v(plain, directory, work, native, signal);
        // HMAC is an internal native equality witness, never a Cryptomator wire field.
        work.reserve("decodedBytes", 32);
        const witness = await native(() => crypto.sign("HMAC", keys.equality!, recomputed!));
        const valid = await native(() => crypto.verify("HMAC", keys.equality!, witness, tag));
        if (!valid) fail("authentication", "Filename authentication failed.");
        let decoded: string;
        try {
          decoded = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
        } catch {
          return fail("profile", "Authenticated filename is not UTF-8.");
        }
        if (
          decoded.normalize("NFC") !== decoded ||
          (decoded.includes("\0") || decoded.includes("/") || decoded.includes("\\")) || decoded === "." ||
          decoded === ".."
        ) fail("profile", "Authenticated filename is outside the inert NFC name profile.");
        signal?.throwIfAborted();
        return { name: decoded, scope: "name-and-parent-authenticated" as const, work: work.inspect() };
      } finally {
        plain?.fill(0);
        recomputed?.fill(0);
        counter.fill(0);
      }
    });
  }

  async open(input: ByteSource, suppliedOpen: CryptomatorOpenOptionsType = {}): Promise<CryptomatorSource> {
    const engine = this.#engine, options = this.#options, { crypto, keys } = engine;
    if (engine.closed) fail("closed", "The vault capability is closed.");
    const opts = { ...suppliedOpen }, { size, identity, stability } = input;
    assertInteger(size, "Encrypted file size");
    if (size < 68) fail("format", "Truncated encrypted file header.");
    if (stability !== undefined && stability !== "immutable" && stability !== "provider" && stability !== "caller") {
      fail("stability", "Unknown source stability.");
    }
    if (!stability && !opts.allowUnverifiedSource) {
      fail("stability", "A stable source or explicit caller assertion is required.");
    }
    if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
      fail("stability", "Source identity must be a bounded string.");
    }
    const source = Object.freeze({ size, read: input.read.bind(input) });
    const body = size - 68, whole = Math.floor(body / 32796), tail = body % 32796;
    if (tail !== 0 && tail < 29) fail("profile", "A partial or explicit empty final chunk is outside this profile.");
    const clearSize = whole * 32768 + (tail ? tail - 28 : 0);
    assertInteger(clearSize, "Plaintext size");
    const chunkCount = whole + (tail ? 1 : 0);
    const policy = narrow(options, opts), fileLedger = createFormatLedger(policy);
    const fileOwners = new Map<FormatLedger, FormatLedger>(engine.owners);
    if (opts.ledger && !fileOwners.has(opts.ledger)) fileOwners.set(opts.ledger, owner(opts.ledger)!);
    const parentSignal = signals(options.signal, opts.signal);
    const opening = accounting(policy, [engine.root, fileLedger, ...fileOwners.values()]);
    return engine.run(async () => {
      parentSignal?.throwIfAborted();
      if (engine.releases.size >= engine.limits.files) fail("limit", "Open plaintext-source limit exceeded.");
      const pendingSlot = () => {};
      engine.releases.add(pendingSlot);
      try {
        opening.reserve("sourceBytes", 68);
        opening.reserve("requests", 1);
        opening.reserve("decodedBytes", 40);
        parentSignal?.throwIfAborted();
        const native = engine.admit(2, parentSignal);
        const header = await extent(source, 0, 68, parentSignal);
        const nonce = header.slice(0, 12);
        let key: CryptoKey;
        const payload = await engine.decryptGcm(keys.gcm!, nonce, header.slice(12), native);
        try {
          for (let i = 0; i < 8; i++) {
            if (payload[i] !== 255) fail("profile", "Unsupported authenticated header reserved value.");
          }
          key = await native(() => crypto.importKey("raw", payload.subarray(8), "AES-GCM", false, ["decrypt"]));
        } finally {
          payload.fill(0);
        }
        const result = new Plaintext({
          engine,
          source,
          stability: stability ?? "caller",
          clearSize,
          chunkCount,
          nonce,
          key,
          policy,
          ledger: fileLedger,
          owners: fileOwners,
          signal: parentSignal,
        });
        parentSignal?.throwIfAborted();
        Plaintext.register(result);
        return Object.freeze(result);
      } finally {
        engine.releases.delete(pendingSlot);
      }
    });
  }

  encrypt(bytes: Uint8Array, options: CryptomatorWriteOptionsType): Promise<Uint8Array<ArrayBuffer>> {
    return encryptContents(this.#engine, this.#options, bytes, options);
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await this.#engine.close();
  }
}
