/**
 * Bounded JSON parsing for untrusted text.
 *
 * `JSON.parse` has no limits: a hostile or broken source can send deep
 * nesting, huge strings or millions of values, and the whole text is built
 * into objects before any check runs. It also keeps only the last of two equal
 * keys, so `{"size": 1, "size": 9}` reads as `9` and the first value is lost
 * without a trace. {@link parseJson} walks the text once, refuses it as soon as
 * one limit is passed or one key repeats, and builds objects without a
 * prototype, so keys such as `__proto__` cannot reach `Object.prototype`.
 *
 * This module is the one JSON scanner in the package. Provider clients, the
 * OCFL inventory reader, the ArFS and Arweave readers, the JWE and Cryptomator
 * header readers and the Zarr metadata reader all call it with their own
 * limits. The two hooks, {@link JsonLimitsType.number} and
 * {@link JsonLimitsType.reserved}, receive the key path of the value, so a
 * format can apply a stricter rule to one field (for example, "`size` at the
 * root must be an exact integer") without a second scanner.
 *
 * @module
 */

/**
 * The keys and array indexes from the root to the current value.
 *
 * The array is borrowed: the parser changes it after the hook returns. Copy it
 * if you must keep it.
 */
export type JsonPathType = readonly (string | number)[];

/**
 * Why a text was refused.
 *
 * - `length`: the text is longer than {@link JsonLimitsType.maxLength}.
 * - `limit`: a token, depth, string or scalar limit was passed.
 * - `syntax`: the text is not JSON, or a hook refused a number.
 * - `duplicate`: one object has the same decoded key twice.
 * - `reserved`: a key was refused by {@link JsonLimitsType.reserved}.
 */
export type JsonFailType = "length" | "limit" | "syntax" | "duplicate" | "reserved";

/** Limits, hooks and error mapping for one {@link parseJson} call. */
export interface JsonLimitsType {
  /** Source name used in error messages, such as `CMIS` or `OCFL inventory`. */
  readonly label: string;
  /** Largest text, in UTF-16 code units. No limit when absent. */
  readonly maxLength?: number;
  /** Values plus object keys. Default 100,000. */
  readonly maxTokens?: number;
  /** Nesting depth of objects and arrays. The root value has depth 0. Default 32. */
  readonly maxDepth?: number;
  /** Longest encoded string, in code units, counted from its opening quote. Default 65,536. */
  readonly maxString?: number;
  /**
   * Longest decoded string, in UTF-8 bytes. No limit when absent.
   *
   * Use this when the value is later written as bytes, so that the limit
   * matches the stored size and not the escaped text.
   */
  readonly maxBytes?: number;
  /** Longest number or literal (`true`, `false`, `null`). Default 128. */
  readonly maxScalar?: number;
  /**
   * Refuse strings with an unpaired surrogate, such as `"\ud800"`.
   *
   * Such a string cannot be encoded as UTF-8 without a replacement character,
   * so two different texts would hash or sign the same way. Default `false`.
   */
  readonly wellFormed?: boolean;
  /**
   * Converts one number. `raw` already matches the JSON number grammar.
   *
   * Return `undefined` to refuse it as a `syntax` failure, or throw your own
   * error. `path` locates the value; use it to apply a field rule.
   * Default {@link readSafeInteger}.
   */
  readonly number?: (raw: string, path: JsonPathType) => unknown;
  /**
   * Returns `true` to refuse `key` in the object at `path`.
   *
   * The default refuses `__proto__`, `constructor` and `prototype` everywhere.
   * The parsed objects have no prototype, so these keys are harmless in the
   * result itself; the reason to refuse them is that schema libraries and
   * plain-object copies often drop or misread them later.
   */
  readonly reserved?: (key: string, path: JsonPathType) => boolean;
  /**
   * Builds the error to throw.
   *
   * The default throws a `RangeError` for `length` and a `TypeError` for
   * everything else, with one generic message that names
   * {@link JsonLimitsType.label}. The `message` argument describes the
   * failure, but it never quotes the text, because a text can carry signed URLs
   * or tokens.
   */
  readonly error?: (kind: JsonFailType, message: string) => Error;
}

/**
 * Accepts an integer that fits a JavaScript number exactly and is not `-0`.
 *
 * Most storage APIs send sizes, offsets and counts this way; a fraction or a
 * value above 2^53 - 1 would silently lose precision.
 *
 * @example
 * ```ts
 * readSafeInteger("42"); // 42
 * readSafeInteger("1.5"); // undefined
 * readSafeInteger("9007199254740993"); // undefined
 * ```
 */
export function readSafeInteger(raw: string): number | undefined {
  if (!/^-?(0|[1-9][0-9]*)$/.test(raw) || raw === "-0") return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Accepts any finite number, but an integer only when it fits exactly.
 *
 * @example
 * ```ts
 * readFiniteNumber("0.25"); // 0.25
 * readFiniteNumber("1e400"); // undefined
 * ```
 */
export function readFiniteNumber(raw: string): number | undefined {
  const value = Number(raw);
  if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) return undefined;
  return value;
}

/** Keys that would reach a prototype if they were assigned on an ordinary object. */
const prototypeKeys = new Set(["__proto__", "constructor", "prototype"]);
/** The default {@link JsonLimitsType.reserved} rule. */
const reservedKey = (key: string): boolean => prototypeKeys.has(key);
/** Characters below U+0020 must be escaped inside a JSON string (RFC 8259, section 7). */
// deno-lint-ignore no-control-regex -- the JSON grammar forbids these raw characters, so the check must name them.
const controls = /[\u0000-\u001f]/;
/** JSON number grammar (RFC 8259, section 6). */
const numberGrammar = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;

/** Space, tab, line feed, carriage return. */
function isSpace(code: number): boolean {
  return code === 32 || code === 10 || code === 13 || code === 9;
}
/** The characters that end a number or literal: space, `,`, `}` and `]`. */
function endsScalar(code: number): boolean {
  return isSpace(code) || code === 44 || code === 125 || code === 93;
}
/** UTF-8 length of a well-formed or lone-surrogate string, without an encoder allocation. */
function utf8Length(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code < 0xdc00 && i + 1 < value.length) {
      const low = value.charCodeAt(i + 1);
      if (low >= 0xdc00 && low < 0xe000) {
        bytes += 4;
        i++;
      } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * Parses JSON text within fixed limits.
 *
 * Objects come back with a `null` prototype, and a repeated key is refused,
 * even when the two spellings differ only in escapes (`"a"` and `"a"`).
 * The parser reads the text once, so the work is linear in its length and
 * stops at the first failure.
 *
 * Failures throw the error built by {@link JsonLimitsType.error}. By default
 * that is a `TypeError` that names the source but never quotes the text, or a
 * `RangeError` when the text is longer than `maxLength`.
 *
 * @example Read a listing from a storage API.
 * ```ts
 * const body = parseJson(await response.text(), { label: "Seafile", maxLength: 8 * 1024 * 1024 });
 * ```
 *
 * @example Keep numbers as strings, for exact decimal fields.
 * ```ts
 * const body = parseJson(text, { label: "pCloud", number: (raw) => raw });
 * ```
 *
 * @example Apply a stricter rule to one field and throw a format error.
 * ```ts
 * const value = parseJson(text, {
 *   label: "ArFS metadata",
 *   maxBytes: 4096,
 *   // `size` at the root must be an exact integer; other numbers are plain.
 *   number: (raw, path) => path.length === 1 && path[0] === "size" ? readSafeInteger(raw) : Number(raw),
 *   error: (_kind, message) => new FormatError("invalid", message),
 * });
 * ```
 */
export function parseJson(text: string, limits: JsonLimitsType): unknown {
  const label = limits.label;
  const error = limits.error ??
    ((kind: JsonFailType) =>
      kind === "length"
        ? new RangeError(`${label} JSON exceeds its lexical budget.`)
        : new TypeError(`Malformed or over-budget ${label} JSON.`));
  const fail = (kind: JsonFailType, message: string): never => {
    throw error(kind, message);
  };
  if (limits.maxLength !== undefined && text.length > limits.maxLength) {
    fail("length", `${label} JSON is longer than ${limits.maxLength} characters.`);
  }
  const maxTokens = limits.maxTokens ?? 100_000;
  const maxDepth = limits.maxDepth ?? 32;
  const maxString = limits.maxString ?? 65_536;
  const maxBytes = limits.maxBytes;
  const maxScalar = limits.maxScalar ?? 128;
  const wellFormed = limits.wellFormed ?? false;
  const number = limits.number ?? readSafeInteger;
  const reserved = limits.reserved ?? reservedKey;
  const path: (string | number)[] = [];
  const length = text.length;
  let at = 0;
  let tokens = 0;

  const space = (): void => {
    while (at < length && isSpace(text.charCodeAt(at))) at++;
  };
  const count = (): void => {
    if (++tokens > maxTokens) fail("limit", `${label} JSON tokens exceed ${maxTokens}.`);
  };
  /**
   * Reads one string; `at` is on its opening quote.
   *
   * `indexOf` finds each candidate closing quote at native speed. A quote with
   * an odd run of backslashes before it is escaped, so the search continues.
   * The search stops once the string would pass `maxString`.
   */
  const string = (): string => {
    const start = at;
    let close = start;
    while (true) {
      close = text.indexOf('"', close + 1);
      if (close < 0 || close - start > maxString) {
        if (close < 0 && length - 1 - start <= maxString) fail("syntax", `${label} JSON string is not closed.`);
        fail("limit", `${label} JSON string is longer than ${maxString} characters.`);
      }
      let slashes = 0;
      while (text.charCodeAt(close - 1 - slashes) === 92) slashes++;
      if (slashes % 2 === 0) break;
    }
    at = close + 1;
    const raw = text.slice(start + 1, close);
    if (controls.test(raw)) fail("syntax", `${label} JSON string has a control character.`);
    let value = raw;
    if (raw.includes("\\")) {
      // JSON.parse checks every escape; its SyntaxError would quote the string, so it is replaced.
      try {
        value = JSON.parse(text.slice(start, at)) as string;
      } catch {
        fail("syntax", `${label} JSON has an invalid string escape.`);
      }
    }
    if (wellFormed && !value.isWellFormed()) fail("syntax", `${label} JSON string has an unpaired surrogate.`);
    if (maxBytes !== undefined && value.length > maxBytes / 3 && utf8Length(value) > maxBytes) {
      fail("limit", `${label} JSON string bytes exceed ${maxBytes} in UTF-8.`);
    }
    return value;
  };
  const value = (depth: number): unknown => {
    count();
    if (depth > maxDepth) fail("limit", `${label} JSON depth exceeds ${maxDepth}.`);
    space();
    const code = text.charCodeAt(at);
    if (code === 34) return string();
    if (code === 123) {
      at++;
      space();
      const object: Record<string, unknown> = Object.create(null);
      if (text.charCodeAt(at) === 125) {
        at++;
        return object;
      }
      while (true) {
        count();
        space();
        if (text.charCodeAt(at) !== 34) fail("syntax", `${label} JSON object key is not a string.`);
        const key = string();
        if (Object.hasOwn(object, key)) fail("duplicate", `${label} JSON has a duplicate decoded key.`);
        if (reserved(key, path)) fail("reserved", `${label} JSON has a reserved key.`);
        space();
        if (text.charCodeAt(at++) !== 58) fail("syntax", `${label} JSON object has no colon after a key.`);
        path.push(key);
        object[key] = value(depth + 1);
        path.pop();
        space();
        const end = text.charCodeAt(at++);
        if (end === 125) return object;
        if (end !== 44) fail("syntax", `${label} JSON object has no comma or closing brace.`);
      }
    }
    if (code === 91) {
      at++;
      space();
      const array: unknown[] = [];
      if (text.charCodeAt(at) === 93) {
        at++;
        return array;
      }
      while (true) {
        path.push(array.length);
        array.push(value(depth + 1));
        path.pop();
        space();
        const end = text.charCodeAt(at++);
        if (end === 93) return array;
        if (end !== 44) fail("syntax", `${label} JSON array has no comma or closing bracket.`);
      }
    }
    const start = at;
    while (at < length && !endsScalar(text.charCodeAt(at))) {
      if (at - start >= maxScalar) fail("limit", `${label} JSON scalar is longer than ${maxScalar} characters.`);
      at++;
    }
    const raw = text.slice(start, at);
    if (raw === "true") return true;
    if (raw === "false") return false;
    if (raw === "null") return null;
    if (!numberGrammar.test(raw)) return fail("syntax", `${label} JSON has an invalid value.`);
    const result = number(raw, path);
    return result === undefined ? fail("syntax", `${label} JSON has a refused number.`) : result;
  };
  const result = value(0);
  space();
  if (at !== length) fail("syntax", `${label} JSON has data after the value.`);
  return result;
}
