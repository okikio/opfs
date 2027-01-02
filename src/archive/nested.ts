/** Traverse a bounded archive stack and stage a complete replacement from the inside out. @module */
import { compressStream, decompressStream } from "../codec/native.ts";
import { FormatError, invalid, unsupported } from "../format/error.ts";
import type { CryptomatorVault } from "../crypto/cryptomator/types.ts";
import { createByteSource } from "../source.ts";
import { collectBytes } from "../stream/source.ts";
import { openSevenReplacement } from "./seven/replace.ts";

/** A selected member in a 7z container or the single plaintext stream of a gzip member. */
export type NestedLayerType =
  | { readonly format: "7z"; readonly member: string }
  | { readonly format: "gzip" }
  | {
    /** Interpret the selected bytes as one resolved format 8 content object. */
    readonly format: "cryptomator";
    /** Borrow the verified vault for as long as the mount is in use. */
    readonly vault: CryptomatorVault;
    /** The host's secure randomness capability for producing replacement contents. */
    readonly random: Pick<Crypto, "getRandomValues">;
  };
export type { CryptomatorVault } from "../crypto/cryptomator/types.ts";

/** Maximum buffered object size and cumulative bytes admitted in one traversal or replacement. */
export interface NestedLimitsType {
  /** Maximum extent of one container or decoded member. Defaults to 16 MiB. */
  readonly maxBytes?: number;
  /** Cumulative decoded and rebuilt layer bytes per operation. Defaults to 64 MiB. */
  readonly maxWorkBytes?: number;
}

/** Validate budgets before acquiring an object or inspecting input bytes. */
export function nestedLimits(options: NestedLimitsType): Required<NestedLimitsType> {
  const { maxBytes = 16 * 1024 * 1024, maxWorkBytes = 64 * 1024 * 1024 } = options;
  for (const size of [maxBytes, maxWorkBytes]) {
    if (!Number.isSafeInteger(size) || size < 1 || size > 0x7fff_ffff) {
      throw new RangeError("Nested byte budgets must be positive integers within the buffered profile.");
    }
  }
  return { maxBytes, maxWorkBytes };
}

type Replace = (replacement: Uint8Array, signal?: AbortSignal) => Promise<Uint8Array>;

function stream(bytes: Uint8Array) {
  return new Blob([new Uint8Array(bytes).buffer]).stream();
}

/** Locate the payload while preserving fixed fields, inline text, and header CRC bytes verbatim. */
function gzipHeader(bytes: Uint8Array): Uint8Array {
  if (bytes.length < 18 || bytes[0] !== 31 || bytes[1] !== 139 || bytes[2] !== 8) {
    throw invalid("Gzip header is missing.");
  }
  const flags = bytes[3]!;
  if ((flags & 4) !== 0) {
    // Extensions such as BGZF can carry lengths or offsets that a replacement would invalidate.
    throw unsupported("Nested gzip replacement does not admit extra fields.");
  }
  let index = 10;
  for (const field of [8, 16]) {
    if ((flags & field) === 0) continue;
    const end = bytes.indexOf(0, index);
    if (end < 0 || end >= bytes.length - 8) throw invalid("Gzip inline text is truncated.");
    index = end + 1;
  }
  if ((flags & 2) !== 0) index += 2;
  if (index > bytes.length - 8) throw invalid("Gzip header overlaps its trailer.");
  return bytes.subarray(0, index);
}

/** A validated stack keeps one inverse per layer, in input order. Publication belongs to the storage owner. */
export async function openNested(
  root: Uint8Array,
  layers: readonly NestedLayerType[],
  { maxBytes, maxWorkBytes }: Required<NestedLimitsType>,
  signal?: AbortSignal,
): Promise<{ readonly bytes: Uint8Array; readonly replace: Replace }> {
  const stages: Replace[] = [];
  let remaining = maxWorkBytes;
  const charge = (length: number) => {
    if (length > maxBytes || length > remaining) {
      throw new FormatError("budget-exceeded", "Nested byte budget exceeded.");
    }
    remaining -= length;
  };
  charge(root.length);
  let bytes = root;
  for (const layer of layers) {
    signal?.throwIfAborted();
    const available = Math.min(remaining, maxBytes);
    if (layer.format === "7z") {
      const opened = await openSevenReplacement(bytes, layer.member, maxBytes, signal);
      charge(opened.size);
      bytes = await opened.read();
      stages.push(opened.replace);
    } else if (layer.format === "cryptomator") {
      const { vault, random } = layer;
      await using opened = await vault.open(createByteSource(bytes), signal ? { signal } : {});
      charge(opened.size);
      bytes = await opened.read(0, opened.size, signal ? { signal } : {});
      stages.push((replacement, active) =>
        vault.encrypt(replacement, { random, maxOutputBytes: maxBytes, ...(active ? { signal: active } : {}) })
      );
    } else {
      const header = gzipHeader(bytes);
      const decoded = decompressStream(stream(bytes), "gzip", {
        maxSourceBytes: maxBytes,
        maxOutputBytes: available,
        maxDecodedBytes: available,
        native: { backend: "pure" },
        ...(signal ? { signal } : {}),
      });
      bytes = await collectBytes(decoded, available, signal, "read", "/");
      charge(bytes.length);
      stages.push(async (replacement, active) => {
        const encoded = compressStream(stream(replacement), "gzip", {
          portableCompression: "fixed",
          maxSourceBytes: maxBytes,
          maxOutputBytes: maxBytes,
          ...(active ? { signal: active } : {}),
        });
        const fresh = await collectBytes(encoded, maxBytes, active, "write", "/");
        const body = fresh.subarray(gzipHeader(fresh).length);
        if (header.length + body.length > maxBytes) {
          throw new FormatError("budget-exceeded", "Preserved gzip header exceeds the nested byte budget.");
        }
        const result = new Uint8Array(header.length + body.length);
        result.set(header);
        result.set(body, header.length);
        return result;
      });
    }
  }
  return {
    bytes,
    async replace(replacement, active) {
      charge(replacement.length);
      let current = replacement;
      for (let at = stages.length - 1; at >= 0; at--) {
        active?.throwIfAborted();
        current = await stages[at]!(current, active);
        charge(current.length);
      }
      return current;
    },
  };
}
