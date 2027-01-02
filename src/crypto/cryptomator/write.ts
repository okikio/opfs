/** Produce an authenticated format 8 content file for an already-resolved vault entry. @module */
import { isBytes, toView } from "../../bytes.ts";
import type { Engine } from "./engine.ts";
import type { CryptomatorOptionsType, CryptomatorWriteOptionsType } from "./types.ts";
import { accounting, copy, fail, narrow, signals } from "./work.ts";

const chunkBytes = 32768;

/** The engine accounts for every native call and keeps the vault alive until encryption settles. */
export function encryptContents(
  engine: Engine,
  options: CryptomatorOptionsType,
  input: Uint8Array,
  supplied: CryptomatorWriteOptionsType,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!isBytes(input)) throw new TypeError("Cryptomator encryption requires readable bytes.");
  const bytes = toView(input);
  const settings = { ...supplied };
  const random = settings.random.getRandomValues.bind(settings.random);
  const signal = signals(options.signal, settings.signal);
  const count = Math.ceil(bytes.length / chunkBytes);
  const length = 68 + bytes.length + count * 28;
  const work = accounting(narrow(options, settings), engine.inherited(settings.ledger));
  return engine.run(async () => {
    signal?.throwIfAborted();
    if (count > engine.limits.chunks) fail("limit", "Cryptomator encryption chunk allowance exceeded.");
    work.reserve("sourceBytes", bytes.length);
    work.reserve("outputBytes", length);
    const call = engine.admit(count + 2, signal);
    const { crypto, keys } = engine;
    const output = new Uint8Array(length);
    const headerNonce = new Uint8Array(12);
    random(headerNonce);
    const header = new Uint8Array(40);
    let contentKey: CryptoKey;
    try {
      header.fill(255, 0, 8);
      random(header.subarray(8));
      contentKey = await call(() => crypto.importKey("raw", header.subarray(8), "AES-GCM", false, ["encrypt"]));
      const sealed = await call(() =>
        crypto.encrypt({ name: "AES-GCM", iv: headerNonce, tagLength: 128 }, keys.gcm!, header)
      );
      output.set(headerNonce);
      output.set(new Uint8Array(sealed), 12);
    } finally {
      header.fill(0);
    }
    const aad = new Uint8Array(20);
    aad.set(headerNonce, 8);
    const indexBytes = new DataView(aad.buffer);
    let offset = 68;
    for (let index = 0; index < count; index++) {
      signal?.throwIfAborted();
      const nonce = new Uint8Array(12);
      random(nonce);
      indexBytes.setBigUint64(0, BigInt(index));
      // WebCrypto jobs are asynchronous. Keep one owned input chunk and clear it after completion.
      const chunk = copy(bytes.subarray(index * chunkBytes, (index + 1) * chunkBytes));
      try {
        const sealed = await call(() =>
          crypto.encrypt({ name: "AES-GCM", iv: nonce, additionalData: aad, tagLength: 128 }, contentKey, chunk)
        );
        output.set(nonce, offset);
        output.set(new Uint8Array(sealed), offset + 12);
        offset += 28 + chunk.length;
      } finally {
        chunk.fill(0);
      }
    }
    signal?.throwIfAborted();
    return output;
  });
}
