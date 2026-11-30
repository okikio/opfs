/** Errors, limits, byte helpers, ledgers and JWT field decoding that every Cryptomator operation shares. @module */
import { isBytes, toView } from "../../bytes.ts";
import { assertInteger, createFormatLedger, resolveLimits } from "../../format/budget.ts";
import { parseJson } from "../../json.ts";
import type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** One operation can consume only its own pre-admitted native calls. */
export type DispatchType = <T>(task: () => Promise<T>) => Promise<T>;

/** Stable failures do not include key bytes, decrypted names, or native exception text. */
export class CryptomatorError extends Error {
  /** Category of the failure. */
  readonly code: "format" | "profile" | "authentication" | "limit" | "closed" | "stability";
  /**
   * Creates the error.
   * @param message Message that explains the failure.
   */
  constructor(code: CryptomatorError["code"], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CryptomatorError";
    this.code = code;
  }
}

/** Throws a `CryptomatorError` with the code. */
export function fail(code: CryptomatorError["code"], message: string): never {
  throw new CryptomatorError(code, message);
}
/** Hard ceilings protect allocation even if a caller supplies a large aggregate ledger. */
export function cap(value: number | undefined, fallback: number, ceiling: number, name: string): number {
  const result = value ?? fallback;
  assertInteger(result, name);
  if (result > ceiling) fail("limit", `${name} exceeds the implementation ceiling.`);
  return result;
}
/** Byte inputs may be cross-realm; copy before the first asynchronous capability call. */
export function copy(input: Uint8Array): Uint8Array<ArrayBuffer> {
  if (!isBytes(input)) throw new TypeError("Expected byte input.");
  return new Uint8Array(toView(input));
}
/** Preserve every parent signal, with no listeners owned by this module. */
export function signals(...values: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = [...new Set(values.filter((value): value is AbortSignal => value !== undefined))];
  return present.length > 1 ? AbortSignal.any(present) : present[0];
}
/** Capturing dispatch prevents later method replacement from changing an admitted aggregate authority. */
export function owner(ledger: FormatLedger | undefined): FormatLedger | undefined {
  return ledger && { reserve: ledger.reserve.bind(ledger), inspect: ledger.inspect.bind(ledger) };
}
/** Intersect per-call limits while retaining opening lifetime ceilings separately. */
export function narrow(left: FormatLimitsType, right: FormatLimitsType): FormatLimitsType {
  const a = resolveLimits(left), b = resolveLimits(right);
  return {
    maxSourceBytes: Math.min(a.maxSourceBytes, b.maxSourceBytes),
    maxRequests: Math.min(a.maxRequests, b.maxRequests),
    maxDecodedBytes: Math.min(a.maxDecodedBytes, b.maxDecodedBytes),
    maxOutputBytes: Math.min(a.maxOutputBytes, b.maxOutputBytes),
  };
}
/** A local receipt plus distinct aggregate owners; refused reservations are never refunded. */
export function accounting(policy: FormatLimitsType, ledgers: readonly (FormatLedger | undefined)[]) {
  const local = createFormatLedger(policy);
  const unique = [...new Set([local, ...ledgers].filter((value): value is FormatLedger => value !== undefined))];
  return {
    reserve(kind: keyof FormatWorkType, count: number) {
      for (const ledger of unique) ledger.reserve(kind, count);
    },
    inspect: local.inspect,
  };
}

/** Strict base64url decoding also rejects aliases in JWT signing fields and stored names. */
export function unbase64(value: string, padded: boolean): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*={0,2}$/.test(value) || (!padded && value.includes("="))) {
    fail("format", "Invalid base64url framing.");
  }
  const bare = value.replace(/=+$/, "");
  if (bare.length % 4 === 1 || (padded && value.length % 4 !== 0)) fail("format", "Invalid base64url length.");
  let text: string;
  try {
    text = atob(bare.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(bare.length / 4) * 4, "="));
  } catch {
    return fail("format", "Invalid base64url value.");
  }
  const bytes = Uint8Array.from(text, (character) => character.charCodeAt(0));
  const canonical = btoa(text).replace(/\+/g, "-").replace(/\//g, "_");
  if ((padded ? canonical : canonical.replace(/=+$/, "")) !== value) fail("format", "Noncanonical base64url value.");
  return bytes;
}
/**
 * Parses one JWT part of the vault configuration.
 *
 * The selected profile has only primitive fields in one flat object, which
 * avoids nested-JSON and duplicate-key ambiguity: a repeated `kid` or
 * `format` is refused. Numbers keep their raw spelling as `{ numeric }` until
 * {@link numberField} admits them, so `1.0` cannot pass for `1`.
 */
export function fields(bytes: Uint8Array): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return fail("format", "Configuration JSON is not UTF-8.");
  }
  const parsed = parseJson(text, {
    label: "Cryptomator configuration",
    maxDepth: 1,
    maxTokens: Number.MAX_SAFE_INTEGER,
    maxString: Number.MAX_SAFE_INTEGER,
    maxScalar: Number.MAX_SAFE_INTEGER,
    reserved: () => false,
    number: (raw) => ({ numeric: raw }),
    error: (_kind, message) => new CryptomatorError("format", message),
  });
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    fail("format", "Configuration must be a JSON object.");
  }
  // parseJson builds objects with a null prototype; a `{ numeric }` wrapper has Object.prototype.
  for (const value of Object.values(parsed)) {
    if (
      Array.isArray(value) || (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === null)
    ) {
      fail("format", "Configuration must contain primitive JSON fields.");
    }
  }
  return parsed as Record<string, unknown>;
}
/** Selected integers retain their signed JSON spelling until canonical, exact admission. */
export function numberField(value: unknown, name: string): number {
  if (
    typeof value !== "object" || value === null || !("numeric" in value) || typeof value.numeric !== "string" ||
    !/^(?:0|[1-9]\d*)$/.test(value.numeric)
  ) {
    return fail("format", `${name} must be a canonical nonnegative JSON integer.`);
  }
  const result = Number(value.numeric);
  assertInteger(result, name);
  return result;
}
/** Fixed-width GF(2^128) doubling: reduction uses a mask rather than a secret-dependent branch. */
export function double(block: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(16);
  for (let i = 0; i < 16; i++) out[i] = (block[i]! << 1) | ((block[i + 1] ?? 0) >>> 7);
  out[15] = out[15]! ^ (0x87 & -(block[0]! >>> 7));
  return out;
}
/** Input sizes, not data values, choose the CMAC/S2V padding branches. */
export function xor(target: Uint8Array, other: Uint8Array, offset = 0): void {
  for (let i = 0; i < other.length; i++) target[offset + i] = target[offset + i]! ^ other[i]!;
}
/** The work owner of one operation, as `accounting` returns it. */
export type AccountingType = ReturnType<typeof accounting>;
