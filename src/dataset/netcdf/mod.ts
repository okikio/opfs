/** Bounded CDF-1/CDF-2 metadata and selected raw numeric ranges. @module */
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type {
  NetcdfAttributeType,
  NetcdfDataset,
  NetcdfDimensionType,
  NetcdfOpenOptionsType,
  NetcdfVariableType,
} from "./types.ts";
import { Header, numberAt, policy, typeOf, widthOf } from "./parse.ts";
import { Dataset } from "./dataset.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Opens ordinary finite CDF-1/CDF-2 layouts. Streaming record counts and overflow
 * vsize declarations are unsupported; HDF5/netCDF-4 and CDF-5 are separate formats. */
export async function openNetcdf(
  input: ByteSource,
  options: NetcdfOpenOptionsType = {},
): Promise<NetcdfDataset> {
  options = { ...options };
  const size = input.size, identity = input.identity, stability = input.stability;
  assertInteger(size, "netCDF source size");
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("Invalid netCDF source identity.");
  }
  if (stability !== undefined && stability !== "immutable" && stability !== "provider" && stability !== "caller") {
    throw new TypeError("Invalid netCDF source stability.");
  }
  if (!stability && options.allowUnverifiedSource !== true) {
    throw unsupported("netCDF requires stable source evidence or allowUnverifiedSource: true.");
  }
  const source: ByteSource = {
    size,
    ...(identity === undefined ? {} : { identity }),
    ...(stability ? { stability } : {}),
    read: input.read.bind(input),
  };
  const local = createFormatLedger(options), opening = options.ledger;
  const lifetime: FormatLedger = {
    reserve(kind, count) {
      local.reserve(kind, count);
      opening?.reserve(kind, count);
    },
    inspect: local.inspect,
  };
  const maxHeader = policy(options.maxHeaderBytes, 8 * 1024 * 1024, "maxHeaderBytes"),
    maxDimensions = policy(options.maxDimensions, 4096, "maxDimensions"),
    maxVariables = policy(options.maxVariables, 4096, "maxVariables"),
    maxAttributes = policy(options.maxAttributes, 16384, "maxAttributes"),
    maxValues = policy(options.maxAttributeValues, 1024 * 1024, "maxAttributeValues"),
    maxRank = policy(options.maxRank, 32, "maxRank"),
    maxElements = policy(options.maxElements, 1024 * 1024, "maxElements"),
    maxSegments = policy(options.maxSegments, 4096, "maxSegments");
  const maxMissingValues = policy(options.maxMissingValues, 4096, "maxMissingValues");
  const recordVsize = options.recordVsize ?? "validate";
  if (recordVsize !== "validate" && recordVsize !== "allow-unpadded") {
    throw new TypeError("Invalid netCDF record vsize policy.");
  }
  const work = new FormatBudget(source, { ...options, ledger: lifetime }, options.signal),
    header = new Header(work, size, maxHeader);
  const magic = await header.take(4);
  if (magic[0] !== 67 || magic[1] !== 68 || magic[2] !== 70) throw unsupported("Not a classic netCDF CDF file.");
  const version = magic[3];
  if (version !== 1 && version !== 2) throw unsupported("Only netCDF CDF-1/CDF-2 are supported.");
  const records = await header.uint();
  if (records === 0xffffffff) throw unsupported("Streaming netCDF record counts are not supported.");
  const dimensions: NetcdfDimensionType[] = [], dimensionNames = new Set<string>();
  let unlimited = -1;
  const dimensionCount = await header.list(10, maxDimensions);
  for (let i = 0; i < dimensionCount; i++) {
    const name = await header.name(), encoded = await header.count();
    if (dimensionNames.has(name)) throw invalid("Duplicate netCDF dimension name.");
    dimensionNames.add(name);
    if (encoded === 0) {
      if (unlimited !== -1) throw invalid("Multiple netCDF unlimited dimensions.");
      unlimited = i;
    }
    dimensions.push(Object.freeze({ id: i, name, length: encoded || records, unlimited: encoded === 0 }));
  }
  let attributeCount = 0, attributeValues = 0;
  const attributes = async (): Promise<readonly NetcdfAttributeType[]> => {
    const count = await header.list(12, maxAttributes - attributeCount);
    attributeCount += count;
    const result: NetcdfAttributeType[] = [], names = new Set<string>();
    for (let i = 0; i < count; i++) {
      const name = await header.name();
      if (names.has(name)) throw invalid("Duplicate netCDF attribute name.");
      names.add(name);
      const type = typeOf(await header.uint()), count = await header.count();
      if (count > maxValues - attributeValues) {
        throw new FormatError("budget-exceeded", "netCDF aggregate attribute value limit exceeded.");
      }
      attributeValues += count;
      const length = toSafeInteger(BigInt(count) * BigInt(widthOf(type)), "netCDF extent"),
        bytes = await header.take(length);
      await header.padding(length);
      // Frozen number arrays keep caller mutation from changing interpretation later.
      work.decoded(count * 8);
      const values: number[] = [], data = createView(bytes);
      for (let index = 0; index < count; index++) values.push(numberAt(data, index * widthOf(type), type));
      result.push(Object.freeze({ name, type, values: Object.freeze(values) }));
    }
    return Object.freeze(result);
  };
  const global = await attributes(), variables: NetcdfVariableType[] = [], names = new Set<string>();
  const deviations: { readonly id: number; readonly declaredVsize: number; readonly expectedVsize: number }[] = [];
  const variableCount = await header.list(11, maxVariables);
  for (let id = 0; id < variableCount; id++) {
    const name = await header.name();
    if (names.has(name)) throw invalid("Duplicate netCDF variable name.");
    names.add(name);
    const rank = await header.count();
    if (rank > maxRank) throw new FormatError("budget-exceeded", "netCDF variable rank limit exceeded.");
    const ids: number[] = [], shape: number[] = [];
    let record = false, elementCount = 1n, slabCount = 1n;
    for (let axis = 0; axis < rank; axis++) {
      const dimid = await header.count(), dimension = dimensions[dimid];
      if (!dimension) throw invalid("Unknown netCDF dimension reference.");
      if (dimension.unlimited) {
        if (axis !== 0) throw invalid("netCDF unlimited dimension must be the first variable axis.");
        record = true;
      }
      ids.push(dimid);
      shape.push(dimension.length);
      elementCount *= BigInt(dimension.length);
      if (!dimension.unlimited) slabCount *= BigInt(dimension.length);
    }
    const attrs = await attributes(), type = typeOf(await header.uint()), vsize = await header.uint();
    if (vsize === 0xffffffff) throw unsupported("netCDF overflow vsize declarations are not supported.");
    const encodedOffset = version === 1
      ? BigInt(createView(await header.take(4)).getInt32(0, false))
      : createView(await header.take(8)).getBigInt64(0, false);
    const offset = toSafeInteger(encodedOffset, "netCDF extent"),
      slabBytes = slabCount * BigInt(widthOf(type)),
      padded = toSafeInteger((slabBytes + 3n) / 4n * 4n, "netCDF extent");
    if (padded !== vsize) deviations.push(Object.freeze({ id, declaredVsize: vsize, expectedVsize: padded }));
    if (offset % 4) throw invalid("netCDF variable start is not four-byte aligned.");
    variables.push(
      Object.freeze({
        id,
        name,
        type,
        dimensions: Object.freeze(ids),
        shape: Object.freeze(shape),
        elements: toSafeInteger(elementCount, "netCDF extent"),
        attributes: attrs,
        offset,
        vsize,
        record,
        recordElements: toSafeInteger(slabCount, "netCDF extent"),
      }),
    );
  }
  let fixedEnd = header.at;
  for (const variable of variables.filter((variable) => !variable.record)) {
    if (variable.offset < fixedEnd) throw invalid("netCDF fixed variables overlap metadata or previous data.");
    fixedEnd = toSafeInteger(BigInt(variable.offset) + BigInt(variable.vsize), "netCDF extent");
    if (fixedEnd > size) throw invalid("Truncated netCDF fixed variable.");
  }
  const recordVariables = variables.filter((variable) => variable.record);
  for (const deviation of deviations) {
    const variable = variables[deviation.id]!;
    if (
      recordVsize !== "allow-unpadded" || recordVariables.length !== 1 || !variable.record ||
      (variable.type !== "byte" && variable.type !== "char" && variable.type !== "short") ||
      (variable.vsize !== variable.recordElements * widthOf(variable.type) && !(records === 0 && variable.vsize === 0))
    ) {
      throw invalid("netCDF vsize disagrees with dimensions and storage type.");
    }
  }
  const recordBase = recordVariables[0]?.offset ?? fixedEnd;
  let paddedStride = 0n;
  for (const variable of recordVariables) {
    if (variable.offset < fixedEnd || BigInt(variable.offset) !== BigInt(recordBase) + paddedStride) {
      throw invalid("Invalid netCDF interleaved record slab layout.");
    }
    paddedStride += BigInt(variable.vsize);
  }
  // The one-record-variable exception drops inter-slab padding, but never changes vsize.
  const single = recordVariables.length === 1 ? recordVariables[0] : undefined;
  const recordStride = toSafeInteger(
    single ? BigInt(single.recordElements) * BigInt(widthOf(single.type)) : paddedStride,
    "netCDF extent",
  );
  if (records && recordVariables.length && BigInt(recordBase) + BigInt(records) * BigInt(recordStride) > BigInt(size)) {
    throw invalid("Truncated netCDF record data.");
  }
  options.signal?.throwIfAborted();
  return Object.freeze(
    new Dataset({
      source,
      signal: options.signal,
      local,
      lifetime,
      opening,
      maxElements,
      maxSegments,
      maxMissingValues,
      info: {
        version,
        records,
        recordStride,
        headerBytes: header.at,
        recordVsize,
        deviations: Object.freeze(deviations),
        dimensions: Object.freeze(dimensions),
        attributes: global,
        variables: Object.freeze(variables),
        work: work.inspect(),
      },
    }),
  );
}

export type {
  NetcdfAttributeType,
  NetcdfDataset,
  NetcdfDimensionType,
  NetcdfOpenOptionsType,
  NetcdfReadOptionsType,
  NetcdfReadType,
  NetcdfStorageType,
  NetcdfValuesType,
  NetcdfVariableType,
} from "./types.ts";
