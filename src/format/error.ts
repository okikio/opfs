/**
 * Archive refusals: one error class with a stable code, and the constructors that format readers throw.
 *
 * Every archive reader in this package reports format, profile, budget and integrity refusals with
 * `FormatError`. A failure from the byte source or a codec keeps its own error instead.
 *
 * @module
 */
import type { JsonFailType } from "../json.ts";
/** Stable failure categories for bounded archive inspection. */
export type FormatErrorCodeType = "invalid-archive" | "unsupported-profile" | "budget-exceeded" | "checksum-mismatch";

/** A format or policy failure; original source/codec failures retain their own errors. */
export class FormatError extends Error {
  /** Machine-readable refusal category, independent of explanatory message text. */
  readonly code: FormatErrorCodeType;

  /** Retain a format, profile, policy or integrity refusal without wrapping source failures. */
  constructor(code: FormatErrorCodeType, message: string) {
    super(message);
    this.name = "FormatError";
    this.code = code;
  }
}

/**
 * Creates the `invalid-archive` error for bytes that break the format: a truncated header, a bad checksum
 * field, an offset outside the file.
 *
 * Call it with `throw` where parsing must stop, so the exit is visible at the call site:
 *
 * ```ts
 * if (header.length < 30) throw invalid("ZIP local header is truncated.");
 * ```
 *
 * Name the format and the broken rule in `message`; it reaches the caller unchanged.
 */
export function invalid(message: string): FormatError {
  return new FormatError("invalid-archive", message);
}

/**
 * Creates the `unsupported-profile` error for valid input that this reader does not implement, such as an
 * unknown compression method or a feature outside the selected profile.
 *
 * Call it with `throw`, like {@link invalid}: `throw unsupported("ZIP method 99 is not supported.");`. The
 * distinction tells a caller that another tool may read the file, while `invalid-archive` means no correct
 * reader can.
 */
export function unsupported(message: string): FormatError {
  return new FormatError("unsupported-profile", message);
}

/**
 * Maps a {@link parseJson} failure to a `FormatError`, for readers whose
 * metadata is JSON (OCFL, ArFS, Arweave, Zarr).
 *
 * A passed limit becomes `budget-exceeded`, so a caller can tell "this file is
 * larger than my policy" from "this file is broken". Every other failure,
 * including a repeated key, becomes `invalid-archive`.
 *
 * ```ts
 * const value = parseJson(text, { label: "OCFL inventory", error: jsonError });
 * ```
 */
export function jsonError(kind: JsonFailType, message: string): FormatError {
  return new FormatError(kind === "limit" || kind === "length" ? "budget-exceeded" : "invalid-archive", message);
}
