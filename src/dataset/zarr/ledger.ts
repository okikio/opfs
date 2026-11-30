/** Store lookup ledgers and descriptor snapshots for Zarr. @module */
import { assertInteger } from "../../format/budget.ts";
import { FormatError } from "../../format/error.ts";
import type { ByteSource } from "../../source.ts";
import type { ZarrObjectLedger } from "./types.ts";

/** Creates a finite explicit lookup owner. No cache, registration or I/O. */
export function createZarrLedger(maxObjects = 4096): ZarrObjectLedger {
  assertInteger(maxObjects, "Zarr object limit");
  let used = 0;
  return {
    reserve(count) {
      assertInteger(count, "Zarr object count");
      if (count > maxObjects - used) throw new FormatError("budget-exceeded", "Zarr object lookup limit exceeded.");
      used += count;
    },
    inspect: () => used,
  };
}

/** Snapshot one returned descriptor. The store contract supplies cross-key stability;
 * optional per-object identity remains evidence only, never authentication. */
export function capture(input: ByteSource, stability: "immutable" | "caller"): ByteSource {
  const size = input.size, identity = input.identity, declared = input.stability, read = input.read;
  assertInteger(size, "Zarr object size");
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("Invalid Zarr object identity.");
  }
  if (declared !== undefined && declared !== "immutable" && declared !== "provider" && declared !== "caller") {
    throw new TypeError("Invalid Zarr object stability.");
  }
  return { size, stability, ...(identity === undefined ? {} : { identity }), read: read.bind(input) };
}
