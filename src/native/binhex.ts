/** Common buffered BinHex behavior across native and Wasm hosts. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError } from "../format/error.ts";

/** Producer options for the buffered BinHex reader. */
export interface BinHexOptionsType {
  /** Allow the alternate macutils identifying comment. */
  readonly macutilsBanner?: boolean;
  /** Require Convert::BinHex padding at the end of the resource fork. */
  readonly perlPadding?: boolean;
}

/** A verified buffered selection, with terminal framing covered only for resource reads. */
export interface BinHexSelectionType {
  readonly bytes: Uint8Array;
  readonly terminalPadding: number | null;
}

/** Read an exact selected fork range. The header and complete selected fork must verify. */
export type BinHexRead = (
  source: Uint8Array,
  fork: "data" | "resource",
  offset: number,
  length: number,
  options?: BinHexOptionsType,
) => BinHexSelectionType;

/** Admit allocations before invoking a foreign function. */
export function admitBinHex(
  source: Uint8Array,
  fork: "data" | "resource",
  offset: number,
  length: number,
  options: BinHexOptionsType = {},
) {
  if (!isBytes(source)) throw new TypeError("BinHex input must be readable bytes.");
  if (fork !== "data" && fork !== "resource") throw new TypeError("Unknown BinHex fork.");
  const bytes = toView(source);
  if (
    !Number.isInteger(offset) || offset < 0 || offset > 0xffffffff || !Number.isInteger(length) || length < 0 ||
    offset + length > 0xffffffff
  ) {
    throw new RangeError("Invalid BinHex range.");
  }
  if (bytes.length > 32 * 1024 * 1024 || length > 16 * 1024 * 1024) {
    throw new FormatError("budget-exceeded", "BinHex input or output exceeds the buffered profile.");
  }
  const flags = Number(fork === "resource") | (Number(options.macutilsBanner === true) << 1) |
    (Number(options.perlPadding === true) << 2);
  return { bytes, flags };
}

/** Translate the same ABI result for all three delivery paths. */
export function binHexPadding(status: number): number | null {
  switch (status) {
    case 0:
      return null;
    case 1:
    case 2:
    case 3:
      return status - 1;
    case -1:
      throw new RangeError("BinHex range lies outside the fork.");
    case -2:
      throw new FormatError("budget-exceeded", "BinHex decoding exceeded the buffered profile.");
    case -3:
      throw new FormatError("invalid-archive", "Truncated or malformed BinHex framing.");
    case -4:
      throw new FormatError("checksum-mismatch", "BinHex header or fork CRC did not match.");
    case -5:
      throw new FormatError("unsupported-profile", "BinHex header version is unsupported.");
    default:
      throw new Error(`BinHex binding returned unexpected status ${status}.`);
  }
}
