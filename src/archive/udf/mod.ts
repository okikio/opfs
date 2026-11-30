/** Bounded UDF 1.02 physical-partition inspection without mounting an image. @module */
import { assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type { UdfArchive, UdfOpenOptionsType } from "./types.ts";
import { admission } from "./parse.ts";
import { readVolume } from "./volume.ts";
import { readTree } from "./tree.ts";
import { Archive } from "./archive.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Parse one physical partition and a bounded directory tree. Payload contents remain unverified. */
export async function openUdf(input: ByteSource, supplied: UdfOpenOptionsType = {}): Promise<UdfArchive> {
  const options = { ...supplied };
  const { size, identity, stability } = input;
  assertInteger(size, "UDF source size");
  if (size % 2048 || size < 257 * 2048) {
    throw invalid("UDF image must contain sector 256 and complete 2048-byte sectors.");
  }
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown UDF source stability.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("UDF identity must be a bounded string.");
  }
  if (!stability && !options.allowUnverifiedSource) {
    throw unsupported("UDF needs stable source evidence or explicit unverified acceptance.");
  }
  const snapshot: ByteSource = {
    size,
    read: input.read.bind(input),
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  };
  const maximum = {
    descriptors: options.maxDescriptors ?? 256,
    entries: options.maxEntries ?? 100000,
    depth: options.maxDepth ?? 64,
    directories: options.maxDirectoryBytes ?? 8 * 1024 * 1024,
    names: options.maxNamesBytes ?? 1024 * 1024,
    extents: options.maxExtents ?? 100000,
  };
  for (const [label, count] of Object.entries(maximum)) assertInteger(count, `UDF maximum ${label}`);
  const local = createFormatLedger(options);
  const opening = options.ledger;
  const lifetime: FormatLedger = {
    reserve(kind, count) {
      local.reserve(kind, count);
      opening?.reserve(kind, count);
    },
    inspect: () => local.inspect(),
  };
  const openingAdmission = admission(lifetime);
  const work = new FormatBudget(snapshot, { ...options, ledger: openingAdmission.ledger }, options.signal);
  const volume = await readVolume(work, size, maximum);
  const entries = await readTree(work, openingAdmission, options.signal, maximum, volume);
  options.signal?.throwIfAborted();
  return Object.freeze(
    new Archive({ snapshot, signal: options.signal, lifetime, opening, volume, entries, work: work.inspect() }),
  );
}

export type {
  UdfArchive,
  UdfEntryType,
  UdfExtentType,
  UdfMemberOptionsType,
  UdfOpenOptionsType,
  UdfReadOptionsType,
  UdfReadType,
} from "./types.ts";
