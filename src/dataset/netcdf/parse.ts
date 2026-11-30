/** netCDF value decoding helpers and the bounded header reader. @module */
import { assertInteger } from "../../format/budget.ts";
import type { FormatBudget } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { NetcdfStorageType } from "./types.ts";

/** Resolves a limit option: the given value or the fallback. */
export function policy(value: number | undefined, fallback: number, label: string): number {
  const count = value ?? fallback;
  assertInteger(count, label);
  return count;
}
/** Returns the size of one value of the type, in bytes. */
export function widthOf(type: NetcdfStorageType): number {
  return type === "double" ? 8 : type === "float" || type === "int" ? 4 : type === "short" ? 2 : 1;
}
/** Maps a netCDF type code to its storage type. */
export function typeOf(code: number): NetcdfStorageType {
  switch (code) {
    case 1:
      return "byte";
    case 2:
      return "char";
    case 3:
      return "short";
    case 4:
      return "int";
    case 5:
      return "float";
    case 6:
      return "double";
    default:
      throw unsupported("Unknown classic netCDF storage type.");
  }
}
/** Reads one big-endian value of the type. */
export function numberAt(data: DataView, offset: number, type: NetcdfStorageType): number {
  switch (type) {
    case "byte":
      return data.getInt8(offset);
    case "char":
      return data.getUint8(offset);
    case "short":
      return data.getInt16(offset, false);
    case "int":
      return data.getInt32(offset, false);
    case "float":
      return data.getFloat32(offset, false);
    case "double":
      return data.getFloat64(offset, false);
  }
}
/** One bounded readahead extent avoids one provider call per header integer. Any bytes
 * fetched beyond the logical header are still charged to source work. */
export class Header {
  at = 0;
  #buffer: Uint8Array = new Uint8Array();
  #start = 0;
  readonly budget: FormatBudget;
  readonly size: number;
  readonly maximum: number;
  constructor(budget: FormatBudget, size: number, maximum: number) {
    this.budget = budget;
    this.size = size;
    this.maximum = maximum;
  }
  async take(length: number): Promise<Uint8Array> {
    assertInteger(length, "netCDF header field bytes");
    if (length > this.maximum - this.at) {
      throw new FormatError("budget-exceeded", "netCDF header byte limit exceeded.");
    }
    this.budget.decoded(length);
    if (length > this.size - this.at) throw invalid("Truncated netCDF header.");
    const result = new Uint8Array(length);
    let copied = 0;
    while (copied < length) {
      if (this.at < this.#start || this.at >= this.#start + this.#buffer.length) {
        this.#start = this.at;
        this.#buffer = await this.budget.read(this.at, Math.min(4096, this.size - this.at, this.maximum - this.at));
      }
      const available = Math.min(length - copied, this.#start + this.#buffer.length - this.at);
      result.set(this.#buffer.subarray(this.at - this.#start, this.at - this.#start + available), copied);
      this.at += available;
      copied += available;
    }
    return result;
  }
  async uint(): Promise<number> {
    return createView(await this.take(4)).getUint32(0, false);
  }
  async count(): Promise<number> {
    const value = await this.uint();
    if (value > 0x7fffffff) throw unsupported("netCDF signed metadata count exceeds supported range.");
    return value;
  }
  async padding(length: number): Promise<void> {
    for (const value of await this.take((4 - length % 4) % 4)) {
      if (value) throw invalid("netCDF header padding must be zero.");
    }
  }
  async name(): Promise<string> {
    const length = await this.count();
    const bytes = await this.take(length);
    await this.padding(length);
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw invalid("Invalid netCDF UTF-8 name.");
    }
    let forbidden = false;
    for (const character of name) {
      const code = character.codePointAt(0)!;
      if (code < 32 || code === 127 || code === 47) forbidden = true;
    }
    if (
      !name || name !== name.normalize("NFC") || !/^[A-Za-z0-9_\u0080-\u{10ffff}]/u.test(name) ||
      forbidden || name.endsWith(" ")
    ) throw invalid("Unsupported netCDF name spelling.");
    return name;
  }
  async list(tag: number, maximum: number): Promise<number> {
    const actual = await this.uint(), count = await this.count();
    if (actual === 0 && count === 0) return 0;
    if (actual !== tag) throw invalid("Invalid netCDF list tag.");
    if (count > maximum) throw new FormatError("budget-exceeded", "netCDF list count limit exceeded.");
    return count;
  }
}
