/** Bounded numeric ORC previews over a borrowed stable byte source. @module */
import { width } from "./values.ts";
import { stripe, type StripeType, type, type TypeType } from "./metadata.ts";
import { limit, Meter, Wire } from "./wire.ts";
import { Ledgers } from "../../format/owners.ts";
import { Dataset } from "./dataset.ts";
import type { OrcColumnType, OrcDataset, OrcOpenOptionsType, OrcPolicyType, OrcStripeType } from "./types.ts";
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Inspect numeric columns, then decode complete selected column streams in each intersecting stripe.
 * Metadata and values have no checksum/authentication claim. Stable replay is a
 * caller/provider contract and is not established by a source identity alone.
 */
export async function openOrc(input: ByteSource, supplied: OrcOpenOptionsType = {}): Promise<OrcDataset> {
  const options = { ...supplied };
  if (options.allowUnverifiedSource !== undefined && typeof options.allowUnverifiedSource !== "boolean") {
    throw new TypeError("ORC unverified-source policy must be boolean.");
  }
  const { size, identity, stability } = input;
  assertInteger(size, "ORC source size");
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("ORC identity must be a bounded string.");
  }
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown ORC source stability.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported("ORC requires stable replay evidence.");
  }
  const source: ByteSource = Object.freeze({
    size,
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
    read: input.read.bind(input),
  });
  const policy: OrcPolicyType = {
    footer: options.maxFooterBytes ?? 8 * 1024 * 1024,
    stripeFooter: options.maxStripeFooterBytes ?? 1024 * 1024,
    input: options.maxSelectedStreamBytes ?? 16 * 1024 * 1024,
    stripes: options.maxStripes ?? 4096,
    columns: options.maxColumns ?? 1024,
    retained: options.maxRetainedMetadataBytes ?? 8 * 1024 * 1024,
    depth: options.maxDepth ?? 32,
    streams: options.maxStreams ?? 65536,
    string: options.maxStringBytes ?? 65536,
    rows: options.maxRows ?? 1048576,
    steps: options.maxSteps ?? 8388608,
  };
  for (const [name, count] of Object.entries(policy)) assertInteger(count, `ORC maximum ${name}`);
  const lifetime = createFormatLedger(options),
    ledgers = new Ledgers(lifetime),
    opening = ledgers.capture(options.ledger);
  const budget = new FormatBudget(
    source,
    { ...options, ledger: ledgers.together([lifetime, opening], options.signal) },
    options.signal,
  );
  const meter = new Meter(policy, options.signal);
  const metadata = async (offset: number, count: number): Promise<Uint8Array> => {
    budget.decoded(count);
    options.signal?.throwIfAborted();
    return (await budget.read(offset, count)).slice();
  };
  if (size < 4) throw invalid("ORC file is too short.");
  const header = await metadata(0, 3);
  if (header[0] !== 79 || header[1] !== 82 || header[2] !== 67) throw invalid("ORC header magic is absent.");
  const postLength = (await metadata(size - 1, 1))[0]!;
  if (postLength === 0 || postLength > size - 4) throw invalid("ORC postscript extent is invalid.");
  const postOffset = size - 1 - postLength, post = new Wire(await metadata(postOffset, postLength), meter);
  let footerLength = 0, metadataLength = 0, compression = 0;
  meter.retain(32);
  const version: number[] = [];
  post.fields({
    1: (t) => {
      footerLength = post.number(t);
    },
    2: (t) => {
      compression = post.number(t, 32);
    },
    4: (t) => {
      post.integers(t, version, 2);
    },
    5: (t) => {
      metadataLength = post.number(t);
    },
    7: (t) => {
      if (post.number(t) !== 0) throw unsupported("ORC encrypted stripe statistics are unsupported.");
    },
    8000: (t) => {
      if (post.text(t) !== "ORC") throw invalid("ORC postscript magic disagrees with its header.");
    },
  });
  if (compression !== 0) throw unsupported("ORC generic compression is outside this profile.");
  if (version.length !== 2 || version[0] !== 0 || (version[1] !== 11 && version[1] !== 12)) {
    throw unsupported("ORC file version is unsupported.");
  }
  const formatVersion = version[1] === 11 ? "0.11" : "0.12";
  if (footerLength > policy.footer) limit("File footer byte");
  const tailLength = toSafeInteger(BigInt(footerLength) + BigInt(metadataLength), `ORC ${"tail length"}`);
  if (footerLength === 0 || tailLength > postOffset - 3) throw invalid("ORC footer/metadata extents are invalid.");
  const footerOffset = postOffset - footerLength, metadataStart = postOffset - tailLength;
  const footer = new Wire(await metadata(footerOffset, footerLength), meter);
  let headerLength = 0, contentLength = 0, rows = 0;
  meter.retain(64);
  const declaredStripes: StripeType[] = [], types: TypeType[] = [];
  footer.fields({
    1: (t) => {
      headerLength = footer.number(t);
    },
    2: (t) => {
      contentLength = footer.number(t);
    },
    3: (t) => {
      if (declaredStripes.length >= policy.stripes) limit("Stripe count");
      declaredStripes.push(stripe(footer.message(t)));
    },
    4: (t) => {
      if (types.length > policy.columns) limit("Schema type count");
      types.push(type(footer.message(t)));
    },
    6: (t) => {
      rows = footer.number(t);
    },
    10: () => {
      throw unsupported("ORC encrypted/masked footers are unsupported.");
    },
  });
  if (headerLength !== 3) throw unsupported("ORC profile requires a three-byte header.");
  // The prose includes the header; the official C++ writer excludes it. Both
  // exact conventions are observable; neither relaxes the independent extents.
  const contentLengthBasis = contentLength === metadataStart
    ? "header-and-body"
    : BigInt(contentLength) + BigInt(headerLength) === BigInt(metadataStart)
    ? "body"
    : undefined;
  if (!contentLengthBasis) throw invalid("ORC declared content length disagrees with its tail.");
  const root = types[0];
  if (
    !root || root.kind !== 12 || root.names.length !== root.children.length || root.children.length !== types.length - 1
  ) throw unsupported("ORC requires a flat STRUCT root.");
  meter.retain(types.length * 16 + 64);
  const seen = new Set<number>(), columns: OrcColumnType[] = [];
  for (let index = 0; index < root.children.length; index++) {
    const id = root.children[index]!, child = types[id];
    if (id === 0 || !child || seen.has(id)) throw invalid("ORC schema child ID is invalid or repeated.");
    seen.add(id);
    if (
      child.children.length || child.names.length || child.kind === 12 || child.kind === 10 || child.kind === 11 ||
      child.kind === 13
    ) throw unsupported("ORC nested schemas are unsupported.");
    meter.retain(96);
    const supported = width(child.kind) !== 0;
    columns.push(
      Object.freeze({
        id,
        name: root.names[index]!,
        kind: child.kind,
        supported,
        ...(supported ? {} : { reason: "ORC leaf is outside the physical numeric profile." }),
      }),
    );
  }
  meter.retain(32);
  const stripes: OrcStripeType[] = [];
  let end = headerLength, rowOffset = 0;
  for (let id = 0; id < declaredStripes.length; id++) {
    const stripe = declaredStripes[id]!;
    const next = toSafeInteger(
      BigInt(stripe.offset) + BigInt(stripe.index) + BigInt(stripe.data) + BigInt(stripe.footer),
      `ORC ${"stripe end"}`,
    );
    if (stripe.offset !== end || next > metadataStart || stripe.footer === 0) {
      throw invalid("ORC stripes overlap, contain unsupported padding, or exceed the body.");
    }
    meter.retain(96);
    stripes.push(
      Object.freeze({
        id,
        offset: stripe.offset,
        rowOffset,
        rows: stripe.rows,
        indexBytes: stripe.index,
        dataBytes: stripe.data,
        footerBytes: stripe.footer,
      }),
    );
    rowOffset = toSafeInteger(BigInt(rowOffset) + BigInt(stripe.rows), `ORC ${"row count"}`);
    end = next;
  }
  if (end !== metadataStart || rowOffset !== rows) {
    throw invalid("ORC stripes disagree with body extent or file row count.");
  }
  options.signal?.throwIfAborted();
  return Object.freeze(
    new Dataset({
      source,
      signal: options.signal,
      policy,
      ledgers,
      lifetime,
      opening,
      rows,
      columns,
      stripes,
      types,
      formatVersion,
      contentLengthBasis,
      work: budget.inspect(),
    }),
  );
}

export type {
  OrcColumnType,
  OrcDataset,
  OrcOpenOptionsType,
  OrcReadOptionsType,
  OrcReadType,
  OrcStripeReadType,
  OrcStripeType,
  OrcValuesType,
} from "./types.ts";
