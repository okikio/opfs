/** Bounded read-only Zarr v2 uncompressed numeric arrays over a snapshot store. @module */
import { resolveLimit } from "../../integer.ts";
import { parseJson } from "../../json.ts";
import { assertInteger, createFormatLedger, toSafeInteger } from "../../format/budget.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import type { ZarrArray, ZarrOpenOptionsType, ZarrStore } from "./types.ts";
import { createZarrLedger } from "./ledger.ts";
import { operate, Reader } from "./reader.ts";
export { createZarrLedger } from "./ledger.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Root fields whose numbers, and the numbers in their arrays, must be exact unsigned integers. */
const integerFields = new Set(["shape", "chunks", "zarr_format"]);
/**
 * Parses `.zarray` metadata and keeps the raw spelling of `fill_value`.
 *
 * `JSON.parse` would round a 64-bit fill such as `9007199254740993` and keep
 * only the last of two `shape` keys, so this reads the text once with
 * {@link parseJson}: depth 32, 100,000 tokens and 128-character scalars bound
 * the work. Numbers in `shape`, `chunks` and `zarr_format` must be exact safe
 * unsigned integers. The fill lexeme is returned so that a 64-bit integer
 * dtype can read it as a `bigint`.
 */
function metadata(text: string): { value: unknown; fillToken: string | undefined } {
  let fillToken: string | undefined;
  const value = parseJson(text, {
    label: "Zarr metadata",
    maxDepth: 32,
    maxTokens: 100_000,
    maxScalar: 128,
    maxString: Number.MAX_SAFE_INTEGER,
    number(raw, path) {
      const field = path[0];
      if (path.length === 1 && field === "fill_value") fillToken = raw;
      const number = Number(raw);
      if (!Number.isFinite(number)) return undefined;
      if (
        typeof field === "string" && integerFields.has(field) &&
        path.every((part, i) => i === 0 || typeof part === "number")
      ) {
        return /^(?:0|[1-9]\d*)$/.test(raw) && Number.isSafeInteger(number) ? number : undefined;
      }
      return number;
    },
    error: () => invalid("Malformed, duplicate or over-budget Zarr metadata JSON."),
  });
  return { value, fillToken };
}

/** Opens a borrowed whole-store snapshot and validates one .zarray before any chunk lookup. */
export async function openZarr(store: ZarrStore, options: ZarrOpenOptionsType = {}): Promise<ZarrArray> {
  options = { ...options };
  const stability = store.stability, open = store.open.bind(store);
  if (stability !== "immutable" && stability !== "caller") {
    throw new TypeError("Zarr requires whole-store immutable or caller snapshot stability.");
  }
  let path = options.path ?? "";
  if (typeof path !== "string" || path.length > 1024) {
    throw new TypeError("Zarr path must be ASCII and at most 1024 characters.");
  }
  for (const character of path) {
    const code = character.charCodeAt(0);
    if (code < 32 || code > 126) throw new TypeError("Zarr logical paths use printable ASCII.");
  }
  path = path.replaceAll("\\", "/").split("/").filter(Boolean).join("/");
  if (path.split("/").some((part) => part === "." || part === "..")) {
    throw new TypeError("Zarr dot path segments are forbidden.");
  }
  const prefix = path ? path + "/" : "";
  const maxMetadata = resolveLimit(options.maxMetadataBytes, 1024 * 1024, Number.MAX_SAFE_INTEGER, "maxMetadataBytes"),
    maxRank = resolveLimit(options.maxRank, 32, Number.MAX_SAFE_INTEGER, "maxRank"),
    maxChunkBytes = resolveLimit(options.maxChunkBytes, 64 * 1024 * 1024, Number.MAX_SAFE_INTEGER, "maxChunkBytes"),
    maxElements = resolveLimit(options.maxElements, 1024 * 1024, Number.MAX_SAFE_INTEGER, "maxElements"),
    maxChunks = resolveLimit(options.maxChunks, 4096, Number.MAX_SAFE_INTEGER, "maxChunks"),
    maxSegments = resolveLimit(options.maxSegments, 4096, Number.MAX_SAFE_INTEGER, "maxSegments"),
    maxPlanSteps = resolveLimit(options.maxPlanSteps, 16 * 1024 * 1024, Number.MAX_SAFE_INTEGER, "maxPlanSteps");
  const lifetime = createFormatLedger(options),
    external = options.ledger,
    lifetimeObjects = createZarrLedger(options.maxObjects),
    externalObjects = options.objectLedger;
  const scope = {
    open,
    stability,
    signal: options.signal,
    lifetime,
    external,
    lifetimeObjects,
    externalObjects,
  };
  const operation = (opts: Parameters<typeof operate>[1]) => operate(scope, opts);
  const opening = operation(options), metaSource = await opening.lookup(prefix + ".zarray");
  if (!metaSource) throw invalid("Zarr .zarray metadata is missing; groups/v3 metadata are not interpreted.");
  if (metaSource.size > maxMetadata) throw new FormatError("budget-exceeded", "Zarr metadata byte limit exceeded.");
  opening.admit(metaSource.size, Math.ceil(metaSource.size / 65536));
  opening.reserve("decodedBytes", metaSource.size);
  opening.signal?.throwIfAborted();
  const metaBytes = new Uint8Array(metaSource.size), metaBudget = opening.budget(metaSource);
  for (let at = 0; at < metaBytes.length; at += 65536) {
    metaBytes.set(await metaBudget.read(at, Math.min(65536, metaBytes.length - at)), at);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(metaBytes);
  } catch {
    throw invalid("Zarr metadata is not UTF-8.");
  }
  const parsed = metadata(text), data = parsed.value;
  if (!data || typeof data !== "object" || Array.isArray(data)) throw invalid("Zarr metadata must be a JSON object.");
  const wire = data as Record<string, unknown>;
  for (const key of ["zarr_format", "shape", "chunks", "dtype", "compressor", "filters", "fill_value", "order"]) {
    if (!Object.hasOwn(wire, key)) throw invalid(`Missing Zarr metadata field ${key}.`);
  }
  if (wire.zarr_format !== 2) throw unsupported("Only Zarr v2 array metadata is supported.");
  if (
    wire.compressor !== null || (wire.filters !== null && (!Array.isArray(wire.filters) || wire.filters.length !== 0))
  ) throw unsupported("Only uncompressed, unfiltered Zarr arrays are supported.");
  const dimensions = (input: unknown, chunks: boolean): number[] => {
    if (!Array.isArray(input) || input.length > maxRank) {
      throw new FormatError("budget-exceeded", "Zarr shape/chunk rank limit exceeded.");
    }
    return input.map((value: unknown) => {
      if (typeof value !== "number") throw invalid("Zarr dimensions must be integers.");
      assertInteger(value, "Zarr dimension");
      if (chunks && value === 0) throw invalid("Zarr chunk dimensions must be positive.");
      return value;
    });
  };
  const shape = dimensions(wire.shape, false), chunks = dimensions(wire.chunks, true);
  if (shape.length !== chunks.length) throw invalid("Zarr chunk and array ranks differ.");
  const elements = toSafeInteger(shape.reduce((product, value) => product * BigInt(value), 1n), "Zarr extent");
  if (typeof wire.dtype !== "string") throw unsupported("Structured Zarr dtypes are unsupported.");
  const dtype = wire.dtype, match = /^([<>|])([biuf])([1248])$/.exec(dtype);
  if (!match) throw unsupported("Unsupported Zarr numeric dtype.");
  const endian = match[1]!, kind = match[2]!, width = Number(match[3]);
  if (
    (kind === "b" && width !== 1) || (kind === "f" && width !== 4 && width !== 8) || (endian === "|" && width !== 1)
  ) throw unsupported("Unsupported Zarr numeric dtype width/byte order.");
  const chunkBytes = toSafeInteger(
    chunks.reduce((product, value) => product * BigInt(value), 1n) * BigInt(width),
    "Zarr extent",
  );
  if (chunkBytes > maxChunkBytes) throw new FormatError("budget-exceeded", "Zarr declared raw chunk limit exceeded.");
  const order = wire.order;
  if (order !== "C" && order !== "F") throw invalid("Zarr order must be C or F.");
  const separator = wire.dimension_separator ?? ".";
  if (separator !== "." && separator !== "/") throw invalid("Invalid Zarr dimension separator.");
  let fillValue: number | bigint | null = null;
  const fill = wire.fill_value;
  if (fill !== null) {
    if (kind === "f") {
      if (typeof fill === "number") fillValue = width === 4 ? Math.fround(fill) : fill;
      else if (fill === "NaN") fillValue = NaN;
      else if (fill === "Infinity") fillValue = Infinity;
      else if (fill === "-Infinity") fillValue = -Infinity;
      else throw invalid("Invalid Zarr floating fill value.");
    } else if (kind === "b") {
      if (fill !== true && fill !== false && fill !== 0 && fill !== 1) {
        throw invalid("Invalid Zarr boolean fill value.");
      }
      fillValue = fill === true || fill === 1 ? 1 : 0;
    } else {
      if (
        typeof fill !== "number" || !parsed.fillToken || !/^-?(?:0|[1-9]\d*)$/.test(parsed.fillToken) ||
        !Number.isSafeInteger(fill)
      ) throw unsupported("Zarr integer fill requires an exact safe JSON integer lexeme.");
      const value = BigInt(parsed.fillToken),
        bits = BigInt(width * 8),
        minimum = kind === "i" ? -(1n << (bits - 1n)) : 0n,
        maximum = kind === "i" ? (1n << (bits - 1n)) - 1n : (1n << bits) - 1n;
      if (value < minimum || value > maximum) throw invalid("Zarr fill exceeds its integer dtype.");
      fillValue = width === 8 ? value : Number(value);
    }
  }
  const strides: bigint[] = new Array(chunks.length);
  let stride = 1n;
  for (let step = 0; step < chunks.length; step++) {
    const axis = order === "C" ? chunks.length - step - 1 : step;
    strides[axis] = stride;
    stride *= BigInt(chunks[axis]!);
  }
  opening.signal?.throwIfAborted();
  return Object.freeze(
    new Reader({
      ...scope,
      prefix,
      maxElements,
      maxChunks,
      maxSegments,
      maxPlanSteps,
      endian,
      kind,
      width,
      strides,
      info: {
        path,
        shape: Object.freeze(shape),
        chunks: Object.freeze(chunks),
        dtype,
        order,
        separator,
        elements,
        chunkBytes,
        fillValue,
        work: opening.inspect(),
      },
    }),
  );
}

export type {
  ZarrArray,
  ZarrLimitsType,
  ZarrObjectLedger,
  ZarrOpenOptionsType,
  ZarrReadOptionsType,
  ZarrReadType,
  ZarrStore,
  ZarrValuesType,
  ZarrWorkType,
} from "./types.ts";
