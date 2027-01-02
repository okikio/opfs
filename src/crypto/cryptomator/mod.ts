/** Selected authenticated Cryptomator format 8 previews; no password or filesystem acquisition. @module */
import { isBytes } from "../../bytes.ts";
import { createFormatLedger } from "../../format/budget.ts";
import type { CryptomatorOptionsType, CryptomatorVault } from "./types.ts";
import { Engine } from "./engine.ts";
import { Vault } from "./vault.ts";
import { cap, copy, fail, fields, numberField, unbase64 } from "./work.ts";
export { CryptomatorError } from "./work.ts";

/**
 * Verify an explicit configuration and acquire nonextractable native keys. The raw key is ENC32 || MAC32.
 * Native jobs are not abortable; opening waits for each to settle before clearing its owned raw copy.
 */
export async function openCryptomator(
  configuration: Uint8Array,
  masterKey: Uint8Array,
  supplied: CryptomatorOptionsType,
): Promise<CryptomatorVault> {
  const options = { ...supplied };
  const configLimit = cap(options.maxConfigurationBytes, 16384, 65536, "Configuration byte limit");
  const nameLimit = cap(options.maxNameBytes, 4096, 16384, "Name byte limit");
  const chunkLimit = cap(options.maxChunks, 256, 4096, "Chunk limit");
  const callLimit = cap(options.maxNativeCalls, 8192, 1000000, "Native call limit");
  const concurrent = cap(options.maxConcurrent, 4, 16, "Concurrent operation limit");
  const fileLimit = cap(options.maxOpenFiles, 64, 1024, "Open file limit");
  if (concurrent === 0) fail("limit", "At least one concurrent operation must be admitted.");
  if (
    !isBytes(configuration) || configuration.byteLength > configLimit || !isBytes(masterKey) ||
    masterKey.byteLength !== 64
  ) {
    fail("format", "Expected a bounded configuration and exactly 64 raw master-key bytes.");
  }
  const subtle = options.subtle;
  const crypto = {
    importKey: subtle.importKey.bind(subtle),
    decrypt: subtle.decrypt.bind(subtle),
    encrypt: subtle.encrypt.bind(subtle),
    sign: subtle.sign.bind(subtle),
    verify: subtle.verify.bind(subtle),
    generateKey: subtle.generateKey.bind(subtle),
  };
  // Original identities stay in the owner map; dispatch wrappers are captured independently.
  const engine = new Engine(
    crypto,
    { calls: callLimit, concurrent, files: fileLimit, chunks: chunkLimit, name: nameLimit },
    createFormatLedger(options),
    options.ledger,
  );
  const keys = engine.keys;
  options.signal?.throwIfAborted();
  for (const ledger of engine.inherited()) ledger.reserve("decodedBytes", configuration.byteLength);
  options.signal?.throwIfAborted();
  const native = engine.admit(6, options.signal);
  const encoded = copy(configuration), raw = copy(masterKey);
  let threshold = 0;
  try {
    options.signal?.throwIfAborted();
    const token = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(encoded);
    if (!/^[\x21-\x7e]+$/.test(token)) fail("format", "Configuration must be a compact JWT.");
    const parts = token.split(".");
    if (parts.length !== 3) fail("format", "Configuration must have three JWT fields.");
    const header = fields(unbase64(parts[0]!, false));
    if (header.alg !== "HS256" || header.typ !== "JWT" || Object.hasOwn(header, "crit")) {
      fail("profile", "Only ordinary HS256 JWT configurations are supported.");
    }
    const signature = unbase64(parts[2]!, false);
    if (signature.length !== 32) fail("format", "HS256 configuration tag must be 32 bytes.");
    const configKey = await native(() =>
      crypto.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"])
    );
    const valid = await native(() =>
      crypto.verify("HMAC", configKey, signature, new TextEncoder().encode(`${parts[0]}.${parts[1]}`))
    );
    if (!valid) fail("authentication", "Configuration authentication failed.");
    const payload = fields(unbase64(parts[1]!, false));
    if (numberField(payload.format, "Vault format") !== 8 || payload.cipherCombo !== "SIV_GCM") {
      fail("profile", "Only format 8 SIV_GCM is supported.");
    }
    threshold = cap(
      numberField(payload.shorteningThreshold, "Shortening threshold"),
      220,
      16384,
      "Shortening threshold",
    );
    if (threshold < 28) fail("profile", "Shortening threshold is too small for ordinary names.");
    keys.gcm = await native(() =>
      crypto.importKey("raw", raw.subarray(0, 32), "AES-GCM", false, ["decrypt", "encrypt"])
    );
    keys.cbc = await native(() => crypto.importKey("raw", raw.subarray(32), "AES-CBC", false, ["encrypt"]));
    keys.ctr = await native(() => crypto.importKey("raw", raw.subarray(0, 32), "AES-CTR", false, ["decrypt"]));
    keys.equality = await native(() =>
      crypto.generateKey({ name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"])
    );
  } finally {
    raw.fill(0);
    encoded.fill(0);
  }
  return Object.freeze(new Vault(engine, options, threshold));
}

export type {
  CryptomatorOpenOptionsType,
  CryptomatorOptionsType,
  CryptomatorReadOptionsType,
  CryptomatorReadType,
  CryptomatorSource,
  CryptomatorVault,
  CryptomatorWriteOptionsType,
} from "./types.ts";
