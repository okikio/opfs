/** Common buffered BinHex behavior across native and Wasm hosts. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError } from "../format/error.ts";

/** Producer options for the buffered BinHex reader. */
export interface BinHexOptionsType {
  /** Allow the alternate macutils identifying comment. */
  readonly macutilsBanner?: boolean;
  /** Require Convert::BinHex padding at the end of the resource fork. */
  readonly perlPadding?: boolean;
  /** Set false to leave a partial selected fork unchecked. Complete selections still verify. */
  readonly verify?: boolean;
}

/** A verified buffered selection, with terminal framing covered only for resource reads. */
export interface BinHexSelectionType {
  /** Owned decoded bytes from the requested data or resource fork. */
  readonly bytes: Uint8Array;
  /** Padding bits reported at the terminal marker, or null when the marker was not observed. */
  readonly terminalPadding: number | null;
  /** True when the selected operation verified the declared data-fork CRC. */
  readonly dataVerified: boolean;
  /** True when the selected operation verified the declared resource-fork CRC. */
  readonly resourceVerified: boolean;
}

/** Read an exact fork range with explicit integrity results. */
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
    (Number(options.perlPadding === true) << 2) | (Number(options.verify === false) << 3);
  return { bytes, flags };
}

/** Translate the same ABI result for all three delivery paths. */
export function binHexEvidence(status: number): Omit<BinHexSelectionType, "bytes"> {
  switch (status) {
    case 0:
      return { terminalPadding: null, dataVerified: true, resourceVerified: false };
    case 4:
      return { terminalPadding: null, dataVerified: false, resourceVerified: false };
    case 1:
    case 2:
    case 3:
      return { terminalPadding: status - 1, dataVerified: true, resourceVerified: true };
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
