/** Private shared BAM header admission. @module */
import type { BamOptionsType } from "../bam.ts";
import type { ByteSourceType } from "../../source.ts";
import { invalid, unsupported } from "../../archive/error.ts";
import { createView } from "../../archive/field.ts";
import { assertEndMarker, Budget, Cursor } from "./bgzf.ts";
import { parseReferenceName } from "./record.ts";
import type { BamReferenceType } from "./record.ts";

export async function openHeader(source: ByteSourceType, options: BamOptionsType) {
  options.signal?.throwIfAborted();
  if (source.stability !== "immutable" && source.stability !== "provider" && source.stability !== "caller") {
    throw new TypeError("BAM requires an explicitly stable byte source.");
  }
  const budget = new Budget(source, options);
  await assertEndMarker(budget, options.signal);
  const cursor = new Cursor(budget, options.signal);
  const magic = await cursor.take(4);
  if (magic[0] !== 66 || magic[1] !== 65 || magic[2] !== 77 || magic[3] !== 1) throw invalid("BAM magic is invalid.");
  const i32 = async (): Promise<number> => createView(await cursor.take(4)).getInt32(0, true);
  const textLength = await i32();
  if (textLength < 0) throw invalid("BAM header text length is negative.");
  if (textLength > budget.limits.maxHeaderBytes) budget.refuse("header text");
  budget.reserve("outputBytes", textLength * 2);
  const textBytes = await cursor.take(textLength);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(textBytes);
  } catch {
    throw invalid("BAM header text is not valid UTF-8.");
  }
  if (text.includes("\0") || text.startsWith("\ufeff")) {
    throw invalid("BAM header text contains NUL or a byte-order mark.");
  }
  if (text && !text.endsWith("\n")) throw unsupported("BAM first profile requires newline-terminated header text.");
  const referenceCount = await i32();
  if (referenceCount < 0) throw invalid("BAM reference count is negative.");
  if (referenceCount > budget.limits.maxReferences) budget.refuse("reference count");
  budget.reserve("outputBytes", referenceCount * 64);
  const references: BamReferenceType[] = [], names = new Set<string>();
  for (let id = 0; id < referenceCount; id++) {
    const nameLength = await i32();
    if (nameLength < 2) throw invalid("BAM reference name length is invalid.");
    if (nameLength > budget.limits.maxNameBytes) budget.refuse("reference name");
    budget.reserve("outputBytes", nameLength * 2);
    const bytes = await cursor.take(nameLength);
    if (bytes[nameLength - 1] !== 0) throw invalid("BAM reference name lacks NUL.");
    const name = parseReferenceName(bytes.subarray(0, nameLength - 1)), length = await i32();
    if (length < 1 || names.has(name)) throw invalid("BAM reference length/name is invalid or duplicated.");
    names.add(name);
    references.push(Object.freeze({ id, name, length }));
  }
  // When textual @SQ records exist, their order and lengths must agree with the binary dictionary.
  let textReferences = 0, lineCount = 0, textAt = 0;
  while (textAt < text.length) {
    if (++lineCount > budget.limits.maxHeaderLines) budget.refuse("header line count");
    const end = text.indexOf("\n", textAt);
    const line = text.slice(textAt, end);
    textAt = end + 1;
    if (!line) throw invalid("BAM header contains an empty line.");
    if (!/^@(HD|SQ|RG|PG|CO)(\t|\r?$)/.test(line)) throw invalid("BAM header line has invalid syntax.");
    if (!line.startsWith("@SQ\t")) continue;
    const fields = line.replace(/\r$/, "").split("\t", 66).slice(1);
    if (fields.length > 64) throw unsupported("BAM textual reference field count exceeds 64.");
    const sn = fields.filter((field) => field.startsWith("SN:")),
      ln = fields.filter((field) => field.startsWith("LN:"));
    const expected = references[textReferences++];
    if (
      sn.length !== 1 || ln.length !== 1 || !expected || sn[0]!.slice(3) !== expected.name ||
      !/^[1-9][0-9]*$/.test(ln[0]!.slice(3)) || Number(ln[0]!.slice(3)) !== expected.length
    ) {
      throw invalid("BAM textual and binary reference dictionaries disagree.");
    }
  }
  if (textReferences && textReferences !== references.length) {
    throw invalid("BAM textual reference dictionary is incomplete.");
  }
  const header = Object.freeze({ text, references: Object.freeze(references) });
  return { header, budget, cursor };
}
