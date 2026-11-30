/** Path, digest, timestamp and JSON checks for OCFL inventories. @module */
import { assertAtMost } from "../../format/budget.ts";
import { invalid, jsonError, unsupported } from "../../format/error.ts";
import { parseJson } from "../../json.ts";

/** Checks that a string is well-formed Unicode and within the length limit. Returns its UTF-8 size. */
export function utf8(value: string, maximum: number, label: string): number {
  assertAtMost(value.length, maximum, label);
  // TextEncoder otherwise silently replaces unpaired surrogates, creating aliases.
  if (!value.isWellFormed()) throw invalid(`${label} has an unpaired surrogate.`);
  const bytes = new TextEncoder().encode(value).length;
  assertAtMost(bytes, maximum, label);
  return bytes;
}
/** Checks a content or logical path of the inventory: relative, with no empty, `.` or `..` segments. */
export function pathOf(value: string, maximum: number): void {
  if (typeof value !== "string") throw invalid("OCFL paths must be strings.");
  utf8(value, maximum, "OCFL path bytes");
  const controls = Array.from(value).some((character) =>
    character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
  );
  if (
    !value || controls || value.includes("\\") || /^[A-Za-z]:/.test(value) ||
    value.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw invalid("OCFL paths must be safe literal relative paths without empty or dot components.");
  }
}
/** Append a separator before sorting so punctuation cannot hide a file/descendant conflict. */
export function nonconflicting(paths: readonly string[]): void {
  const ordered = paths.map((path) => path + "/").sort();
  for (let index = 1; index < ordered.length; index++) {
    if (ordered[index]!.startsWith(ordered[index - 1]!)) throw invalid("Duplicate or conflicting OCFL file paths.");
  }
}

/** Checks a hexadecimal digest, with an exact length when one is given, and returns it in lower case. */
export function hex(value: string, length?: number): string {
  if (!/^[0-9a-fA-F]+$/.test(value) || (length !== undefined && value.length !== length)) {
    throw invalid("Malformed OCFL hexadecimal digest.");
  }
  return value.toLowerCase();
}
/**
 * Parses an OCFL inventory within the policy limits.
 *
 * A repeated key is refused, because `JSON.parse` keeps only the last copy and
 * an inventory with two `head` or two `manifest` values has no single meaning.
 * Zod drops a `__proto__` key without an error, so that key is refused too,
 * except directly inside `fixity`, where the keys are algorithm labels that
 * the reader never uses as object properties.
 */
export function parseInventory(text: string, depth: number, tokens: number, stringBytes: number): unknown {
  return parseJson(text, {
    label: "OCFL inventory",
    maxDepth: depth,
    maxTokens: tokens,
    maxString: stringBytes * 6 + 2,
    maxBytes: stringBytes,
    maxScalar: Number.MAX_SAFE_INTEGER,
    wellFormed: true,
    reserved: (key, path) => key === "__proto__" && !(path.length === 1 && path[0] === "fixity"),
    number: Number,
    error: jsonError,
  });
}
/** RFC3339 profile admits calendar-valid dates and zones, but refuses leap seconds without a leap-second table. */
export function timestamp(value: string): void {
  const m = /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!m) throw invalid("OCFL created requires an RFC3339 timestamp with seconds and zone.");
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (second === 60) throw unsupported("OCFL timestamp leap seconds are outside this reader profile.");
  const days = [
    31,
    year! % 4 === 0 && (year! % 100 !== 0 || year! % 400 === 0) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  if (
    month! < 1 || month! > 12 || day! < 1 || day! > days[month! - 1]! || hour! > 23 || minute! > 59 || second! > 59 ||
    (m[7] && (+m[8]! > 23 || +m[9]! > 59))
  ) throw invalid("Invalid OCFL timestamp calendar or zone.");
}
