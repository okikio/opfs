/** Bounded Apple-profile XAR1 inspection. The heap is borrowed, never extracted to host paths. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { XmlElement } from "@std/xml/types";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { parseXmlRoot } from "../../xml.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import type { XarArchive, XarChecksumStatusType, XarEntryType, XarOpenOptionsType } from "./types.ts";
import { Archive } from "./archive.ts";
import {
  algorithm,
  check,
  child,
  collect,
  decimal,
  digestOf,
  elements,
  inflate,
  scalar,
  wide,
  XarBudget,
} from "./work.ts";
import type { DataType } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export type { XarIndexType } from "../../native/xar.ts";
export {
  indexXarWorker,
  readXarWorker,
  serveXarWorker,
  type XarWorkerBackendType,
  type XarWorkerOptionsType,
  type XarWorkerSelectionType,
} from "./worker.ts";
export { readXarBatchWorker, serveXarBatchWorker, type XarBatchWorkerBackendType } from "./batch-worker.ts";
export type { XarBatchItemType } from "../../native/xar.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
/**
 * Index Apple-style XAR1 with a 28-byte header. Header codes 3/4 are SHA256/SHA512;
 * the different named-hash extension in historical XAR documentation is rejected.
 * The compressed TOC is materialized and decoded once. Heap member bytes are read only on selection.
 */
export async function openXar(input: ByteSource, options: XarOpenOptionsType = {}): Promise<XarArchive> {
  options = { ...options };
  const { size, identity, stability } = input;
  assertInteger(size, "XAR source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown XAR source stability.");
  }
  if (!stability && !options.allowUnverifiedSource) {
    throw unsupported("XAR requires stable source evidence or explicit unverified-source acceptance.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("XAR identity exceeds 8192 UTF16 code units.");
  }
  const source: ByteSource = {
    size,
    read: input.read.bind(input),
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  };
  const policy = {
    toc: options.maxTocBytes ?? 1048576,
    xml: options.maxXmlBytes ?? 1048576,
    entries: options.maxEntries ?? 10000,
    tokens: options.maxXmlTokens ?? 20000,
    metadata: options.maxMetadataBytes ?? 4194304,
    path: options.maxPathBytes ?? 4096,
    verify: options.maxVerifyBytes ?? 1048576,
    member: options.maxMemberBytes ?? 16777216,
  };
  for (const [name, count] of Object.entries(policy)) assertInteger(count, name);
  if (
    policy.toc > 8388608 || policy.xml > 8388608 || policy.tokens > 30000 || policy.verify > 16777216 ||
    policy.member > 67108864
  ) {
    throw new RangeError("XAR implementation ceiling exceeded.");
  }
  // Capture the injected operation before source awaits can run foreign application callbacks.
  const subtle = options.subtle === undefined ? undefined : { digest: options.subtle.digest.bind(options.subtle) };
  const aggregate = createFormatLedger(options);
  const reserve = (kind: keyof FormatWorkType, count: number): void => {
    aggregate.reserve(kind, count);
    options.ledger?.reserve(kind, count);
  };
  const opening = new XarBudget(source, options, options.signal, reserve);
  const header = await opening.read(0, 28);
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (view.getUint32(0) !== 0x78617221) throw invalid("Missing XAR magic.");
  if (view.getUint16(4) !== 28 || view.getUint16(6) !== 1) {
    throw unsupported("Only 28-byte Apple-profile XAR1 headers are supported.");
  }
  const compressed = wide(view, 8), decoded = wide(view, 16), code = view.getUint32(24);
  const name = code === 0 ? "none" : code === 1 ? "sha1" : code === 3 ? "sha256" : code === 4 ? "sha512" : undefined;
  if (name === undefined) throw unsupported("Unsupported Apple XAR TOC checksum code.");
  assertAtMost(compressed, policy.toc, "XAR compressed TOC");
  assertAtMost(decoded, policy.xml, "XAR XML bytes");
  assertAtMost(decoded, policy.metadata, "XAR retained metadata");
  assertExtent(size, 28, compressed);
  if (options.verifyToc !== false && name !== "none") {
    if (!subtle) throw unsupported("XAR TOC verification requires caller-supplied SubtleCrypto.");
    assertAtMost(compressed, policy.verify, "XAR verification bytes");
  }
  opening.decoded(decoded + (options.verifyToc !== false && name !== "none" ? compressed : 0));
  const packed = await collect(opening, 28, compressed);
  const xml = await inflate(packed, decoded, options.signal);
  const value = new TextDecoder("utf-8", { fatal: true }).decode(xml);
  if (/<!DOCTYPE|<!ENTITY/i.test(value)) throw unsupported("XAR DTD/entity declarations are forbidden.");
  let tokens = 0;
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) === 60) assertAtMost(++tokens, policy.tokens, "XAR XML tokens");
  }
  const root = parseXmlRoot(value);
  const pending = [root];
  while (pending.length) {
    const node = pending.pop()!;
    if (
      node.name.raw.includes(":") || Object.keys(node.attributes).some((key) => key.includes(":") || key === "xmlns")
    ) throw unsupported("XAR XML namespaces are not supported.");
    const seen = new Set<string>();
    for (const item of elements(node)) {
      const key = item.name.raw;
      if (key !== "file" && key !== "ea" && seen.has(key)) throw invalid(`Duplicate XAR ${key} field.`);
      seen.add(key);
      pending.push(item);
    }
  }
  if (root.name.raw !== "xar") throw invalid("XAR root element is missing.");
  const toc = child(root, "toc");
  if (!toc) throw invalid("XAR TOC is missing.");
  if (["heap", "encoding", "encryption"].some((name) => child(toc, name))) {
    throw unsupported("Whole-heap XAR transforms are not supported.");
  }
  const heap = 28 + compressed;
  const heapSize = size - heap;
  const checksum = child(toc, "checksum");
  let tocStatus: XarChecksumStatusType = "not-provided";
  let checksumRange: { offset: number; length: number } | undefined;
  if (name === "none") {
    if (checksum && checksum.attributes.style !== "none") throw invalid("XAR header/TOC checksum disagreement.");
  } else {
    if (!checksum || checksum.attributes.style !== name) throw invalid("XAR header/TOC checksum disagreement.");
    const offset = decimal(scalar(checksum, "offset")), length = decimal(scalar(checksum, "size"));
    if (length !== algorithm(name).size) throw invalid("XAR TOC digest length disagrees with algorithm.");
    assertExtent(heapSize, offset, length);
    checksumRange = { offset, length };
    tocStatus = "pending";
    if (options.verifyToc !== false) {
      const expected = await opening.read(heap + offset, length);
      await check(
        packed,
        { algorithm: name, hex: Array.from(expected, (byte) => byte.toString(16).padStart(2, "0")).join("") },
        subtle!,
        options.signal,
      );
      tocStatus = "verified";
    }
  }
  function dataOf(node: XmlElement, attribute = false): DataType {
    for (const item of elements(node)) {
      if (
        !(attribute && item.name.raw === "name") &&
        !["offset", "length", "size", "encoding", "archived-checksum", "extracted-checksum"].includes(item.name.raw)
      ) throw unsupported("Unsupported XAR data transform or inline content.");
    }
    const offset = decimal(scalar(node, "offset")),
      length = decimal(scalar(node, "length")),
      size = decimal(scalar(node, "size"));
    assertExtent(heapSize, offset, length);
    if (
      checksumRange && length && offset < checksumRange.offset + checksumRange.length &&
      checksumRange.offset < offset + length
    ) throw invalid("XAR data overlaps the TOC digest.");
    const encoding = child(node, "encoding")?.attributes.style ?? "application/octet-stream";
    if (encoding === "application/octet-stream" && length !== size) throw invalid("XAR stored sizes disagree.");
    const archived = digestOf(node, "archived-checksum"), extracted = digestOf(node, "extracted-checksum");
    return {
      extent: Object.freeze({ offset, length, size, encoding }),
      ...(archived ? { archived } : {}),
      ...(extracted ? { extracted } : {}),
    };
  }
  const entries: XarEntryType[] = [], data: (DataType | undefined)[] = [];
  const ids = new Map<string, number>(), paths = new Set<string>();
  const links: (string | undefined)[] = [];
  let retained = decoded;
  const stack = elements(toc).filter((node) => node.name.raw === "file").reverse().map((node) => ({
    node,
    parent: "",
    depth: 1,
  }));
  while (stack.length) {
    const { node, parent, depth } = stack.pop()!;
    assertAtMost(entries.length + 1, policy.entries, "XAR entries");
    assertAtMost(depth, 32, "XAR file depth");
    assertAtMost(retained + 256, policy.metadata, "XAR retained metadata");
    retained += 256;
    const fileId = node.attributes.id;
    if (!fileId || !/^(0|[1-9][0-9]*)$/.test(fileId) || ids.has(fileId)) {
      throw invalid("XAR file IDs must be unique unsigned decimals.");
    }
    ids.set(fileId, entries.length);
    const nameOf = scalar(node, "name");
    if (
      !nameOf || nameOf === "." || nameOf === ".." || Array.from(nameOf).some((part) => {
        const code = part.codePointAt(0)!;
        return code < 32 || code === 127 || code === 47 || code === 92 || (code >= 0xd800 && code <= 0xdfff);
      })
    ) {
      throw unsupported("XAR unsafe filename component.");
    }
    const nameNode = child(node, "name")!;
    if (Object.keys(nameNode.attributes).length) throw unsupported("Encoded XAR names are outside this UTF8 profile.");
    const path = parent ? `${parent}/${nameOf}` : nameOf;
    assertAtMost(path.length, policy.path, "XAR path bytes");
    const pathBytes = new TextEncoder().encode(path).length;
    assertAtMost(pathBytes, policy.path, "XAR path bytes");
    assertAtMost(retained + pathBytes, policy.metadata, "XAR retained metadata");
    retained += pathBytes;
    if (paths.has(path)) throw invalid("Duplicate XAR logical path.");
    paths.add(path);
    const type = scalar(node, "type"), dataNode = child(node, "data");
    const declared = child(node, "type")?.attributes.link;
    let link: string | undefined;
    if (type === "hardlink") {
      if (!declared || child(node, "link")) throw invalid("XAR hardlink requires one link declaration.");
      if (declared !== "original") {
        if (!/^[1-9][0-9]*$/.test(declared) || dataNode || child(node, "size")) {
          throw invalid("XAR hardlink alias must declare only a target file ID for its body.");
        }
        assertAtMost(retained + declared.length, policy.metadata, "XAR retained metadata");
        retained += declared.length;
        link = declared;
      }
    } else if (declared !== undefined) {
      throw invalid("XAR link ID is only allowed on a hardlink type.");
    }
    links.push(link);
    if (child(node, "encryption")) throw unsupported("Encrypted XAR members are not supported.");
    if (child(node, "content") || child(node, "encoding")) {
      throw unsupported("XAR inline content or file transforms are not supported.");
    }
    const content = dataNode ? dataOf(dataNode) : undefined;
    if (
      !content && (type === "file" || type === "hardlink") && child(node, "size") && decimal(scalar(node, "size")) !== 0
    ) {
      throw invalid("XAR regular file declares bytes without a data extent.");
    }
    const attributes: XarEntryType["attributes"][number][] = [];
    for (const ea of elements(node).filter((item) => item.name.raw === "ea")) {
      assertAtMost(retained + 128, policy.metadata, "XAR retained metadata");
      retained += 128;
      const { extent, archived, extracted } = dataOf(ea, true);
      attributes.push(Object.freeze({
        name: scalar(ea, "name"),
        extent,
        checksums: Object.freeze({ ...(archived && { archived }), ...(extracted && { extracted }) }),
      }));
    }
    entries.push(
      Object.freeze({
        id: entries.length,
        fileId,
        path,
        type,
        ...(content
          ? {
            data: content.extent,
            checksums: Object.freeze({
              ...(content.archived ? { archived: content.archived } : {}),
              ...(content.extracted ? { extracted: content.extracted } : {}),
            }),
          }
          : {}),
        attributes: Object.freeze(attributes),
      }),
    );
    data.push(content);
    const nested = elements(node).filter((item) => item.name.raw === "file");
    if (nested.length && type !== "directory") throw invalid("Only XAR directories can contain child files.");
    for (let index = nested.length - 1; index >= 0; index--) {
      stack.push({ node: nested[index]!, parent: path, depth: depth + 1 });
    }
  }
  // Resolve direct aliases after the full TOC is available. An alias keeps its own attributes.
  links.forEach((link, index) => {
    if (link === undefined) return;
    const ordinal = ids.get(link);
    const original = ordinal === undefined ? undefined : entries[ordinal];
    if (ordinal === undefined || original?.type !== "hardlink" || links[ordinal] !== undefined) {
      throw invalid("XAR hardlink alias must reference an original hardlink.");
    }
    data[index] = data[ordinal];
    if (original.data) {
      entries[index] = Object.freeze({
        ...entries[index]!,
        data: original.data,
        ...(original.checksums ? { checksums: original.checksums } : {}),
      });
    }
  });
  return Object.freeze(
    new Archive({
      source,
      options,
      reserve,
      subtle,
      policy: { verify: policy.verify, member: policy.member },
      heap,
      entries: Object.freeze(entries),
      data,
      toc: Object.freeze({ checksum: name, status: tocStatus }),
      work: opening.inspect(),
    }),
  );
}

export type {
  XarArchive,
  XarBatchOptionsType,
  XarBatchSelectionType,
  XarChecksumStatusType,
  XarChecksumType,
  XarEntryType,
  XarExtentType,
  XarOpenOptionsType,
  XarReadOptionsType,
  XarReadType,
} from "./types.ts";

export type { DedicatedWorkerType, WorkerMessageScope } from "../../worker/request.ts";
export type { XarWorkerNativeType } from "./worker.ts";
