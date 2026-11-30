/** FITS card parsing and checksum helpers. @module */
import { assertInteger } from "../../format/budget.ts";
import { invalid } from "../../format/error.ts";
import { createView } from "../../format/field.ts";

/** Resolves a limit option: the given value or the fallback. */
export function policy(value: number | undefined, fallback: number, label: string): number {
  const result = value ?? fallback;
  assertInteger(result, label);
  return result;
}
/** Parse a value without treating a slash inside a quoted string as a comment. */
export function parseCardValue(card: string): string | bigint | number | boolean {
  if (card.slice(8, 10) !== "= ") throw invalid("FITS interpreted keyword lacks '= ' value indicator.");
  const text = card.slice(10).trimStart();
  if (text.startsWith("'")) {
    let result = "";
    for (let i = 1; i < text.length; i++) {
      if (text[i] !== "'") {
        result += text[i];
        continue;
      }
      if (text[i + 1] === "'") {
        result += "'";
        i++;
        continue;
      }
      const rest = text.slice(i + 1).trim();
      if (rest && !rest.startsWith("/")) throw invalid("FITS string has trailing non-comment data.");
      return result.trimEnd();
    }
    throw invalid("Unterminated FITS string.");
  }
  const token = text.split("/")[0]!.trim();
  if (token === "T" || token === "F") return token === "T";
  if (/^[+-]?\d+$/.test(token)) return BigInt(token);
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[ED][+-]?\d+)?$/.test(token)) {
    const result = Number(token.replace("D", "E"));
    if (!Number.isFinite(result)) throw invalid("Non-finite FITS header number.");
    return result;
  }
  throw invalid("Unsupported FITS interpreted keyword value.");
}
/** Reads the integer value of a header card. */
export function integerValue(card: string): bigint {
  const value = parseCardValue(card);
  if (typeof value !== "bigint") throw invalid("FITS integer keyword requires decimal integer syntax.");
  return value;
}
/** FITS checksums use big-endian 32-bit one's-complement addition, including padding. */
export function sum32(bytes: Uint8Array, state: number): number {
  const data = createView(bytes);
  for (let i = 0; i < bytes.length; i += 4) {
    const sum = state + data.getUint32(i, false);
    state = (sum >>> 0) + Math.floor(sum / 0x100000000);
  }
  return state >>> 0;
}
