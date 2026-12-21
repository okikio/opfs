/** Admission and status mapping shared by buffered native DEFLATE readers. @module */
import { isBytes, toView } from "../bytes.ts";
import { FormatError } from "../format/error.ts";

/** Decodes one exact raw, zlib or gzip stream. Framed reads check their checksums. */
export type DeflateRead = (
  source: Uint8Array,
  format: "deflate-raw" | "deflate" | "gzip",
  length: number,
) => Uint8Array;

export function admitDeflate(source: Uint8Array, format: Parameters<DeflateRead>[1], length: number) {
  if (!isBytes(source)) throw new TypeError("DEFLATE input must be readable bytes.");
  if (!Number.isSafeInteger(length) || length < 0) throw new RangeError("Invalid DEFLATE decoded length.");
  const bytes = toView(source);
  if (bytes.length > 32 * 1024 * 1024 || length > 16 * 1024 * 1024) checkDeflateStatus(-10);
  let mode: number;
  switch (format) {
    case "deflate-raw":
      mode = 0;
      break;
    case "deflate":
      mode = 1;
      break;
    case "gzip":
      mode = 2;
      break;
    default:
      throw new TypeError("Unknown DEFLATE framing.");
  }
  return { bytes, mode };
}

/** Translate the shared bounded decode status without reinterpreting unknown host failures. */
export function checkDeflateStatus(status: number): void {
  switch (status) {
    case 0:
      return;
    case -2:
      throw new RangeError("Invalid DEFLATE binding range.");
    case -10:
      throw new FormatError("budget-exceeded", "DEFLATE exceeds the buffered profile.");
    case -11:
      throw new FormatError("invalid-archive", "DEFLATE framing or decoded size is invalid.");
    case -12:
      throw new FormatError("checksum-mismatch", "DEFLATE frame checksum failed.");
    case -13:
      throw new FormatError("unsupported-profile", "Preset-dictionary zlib streams are unsupported.");
    default:
      throw new Error(`DEFLATE binding returned unexpected status ${status}.`);
  }
}
