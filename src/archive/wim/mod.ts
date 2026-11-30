/** Ordinary stored/XPRESS/LZX WIM resource and selected-image inspection; no Windows restoration. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { parseXmlRoot } from "../../xml.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { hex } from "../../bytes.ts";
import type { WimArchive, WimImageType, WimOpenOptionsType, WimResourceType } from "./types.ts";
import { WimBudget } from "./budget.ts";
import { Archive } from "./archive.ts";
import { children, extent, scalar } from "./parse.ts";
import type { PolicyType } from "./parse.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
/**
 * Opens a Windows Imaging (WIM) file and indexes its images and resources, without reading any file tree.
 *
 * Opening reads the header, the XML image list and the resource table. A WIM can hold many images, such as the
 * editions of an install disk, and each image's directory tree is a large compressed resource. So the trees are
 * read only when you call `image(index)` for the image you want. Resources are stored, XPRESS Huffman or LZX
 * compressed (32 KiB chunks); a read decodes only the chunks that cover the requested range.
 *
 * WIM records a SHA-1 for each resource. Reads check it by default, which needs `subtle` and decodes the whole
 * resource; set `verify: false` to skip the check, and the result reports `integrity: "pending"`. Reparse points are
 * reported and not followed. Split WIMs, versions other than 1.13 and other compression formats, such as solid LZMS,
 * are refused with `FormatError` code `unsupported-profile`. The source must declare its stability, or you must set
 * `allowUnverifiedSource`.
 *
 * @example List the files of the first image and read one.
 * ```ts
 * import { openWim } from "@okikio/opfs/archive/wim";
 * import { createBlobSource } from "@okikio/opfs/source";
 *
 * const wim = await openWim(createBlobSource(file), { subtle: crypto.subtle });
 * const first = await wim.image(1);
 * for (const entry of first.entries) console.log(entry.type, entry.path);
 * const file = first.entries.find((entry) => entry.type === "file");
 * if (file) console.log((await first.read(file.id)).bytes.byteLength);
 * ```
 */
export async function openWim(input: ByteSource, options: WimOpenOptionsType = {}): Promise<WimArchive> {
  options = { ...options };
  const { size, identity, stability } = input;
  assertInteger(size, "WIM source size");
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown WIM stability evidence.");
  }
  if (!stability && !options.allowUnverifiedSource) {
    throw unsupported("WIM requires stable source evidence or explicit unverified-source acceptance.");
  }
  if (identity !== undefined && (typeof identity !== "string" || identity.length > 8192)) {
    throw new TypeError("WIM identity exceeds 8192 UTF16 code units.");
  }
  const source: ByteSource = {
    size,
    read: input.read.bind(input),
    ...(identity === undefined ? {} : { identity }),
    ...(stability === undefined ? {} : { stability }),
  };
  const digest = options.subtle?.digest.bind(options.subtle);
  const policy: PolicyType = {
    images: options.maxImages ?? 128,
    resources: options.maxResources ?? 50000,
    index: options.maxResourceIndexBytes ?? 16777216,
    table: options.maxTableBytes ?? 4194304,
    xml: options.maxXmlBytes ?? 1048576,
    verify: options.maxVerifyBytes ?? 1048576,
    chunkTable: options.maxChunkTableBytes ?? 262144,
    chunks: options.maxXpressChunks ?? 65536,
    steps: options.maxXpressSteps ?? 16777216,
    lzxChunks: options.maxLzxChunks ?? 65536,
    lzxSteps: options.maxLzxSteps ?? 16777216,
    lzxBlocks: options.maxLzxBlocks ?? 8192,
  };
  for (const [name, value] of Object.entries(policy)) assertInteger(value, name);
  if (
    policy.table > 8388608 || policy.xml > 8388608 || policy.verify > 16777216 ||
    policy.chunkTable > 2097152 || policy.chunks > 262144 || policy.steps > 67108864 ||
    policy.lzxChunks > 262144 || policy.lzxSteps > 67108864 || policy.lzxBlocks > 65536
  ) {
    throw new RangeError("WIM implementation ceiling exceeded.");
  }
  const openingLedger = createFormatLedger(options);
  const reserve = (kind: keyof FormatWorkType, count: number): void => {
    openingLedger.reserve(kind, count);
    options.ledger?.reserve(kind, count);
  };
  const opening = new WimBudget(source, options, options.signal, reserve);
  const header = await opening.work.read(0, 208),
    view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  if (hex(header.subarray(0, 8)) !== "4d5357494d000000") throw invalid("Missing ordinary MSWIM signature.");
  if (view.getUint32(8, true) !== 208 || view.getUint32(12, true) !== 0x10d00) {
    throw unsupported("Only 208-byte ordinary WIM version 1.13 is supported.");
  }
  const flags = view.getUint32(16, true), mode = flags & 0x60002;
  const xpress = mode === 0x20002, lzx = mode === 0x40002, compressedProfile = xpress || lzx;
  const compression = lzx ? "lzx" : "xpress-huffman";
  if (
    flags & ~0x60086 || (mode !== 0 && !compressedProfile) ||
    view.getUint32(20, true) !== (compressedProfile ? 32768 : 0)
  ) {
    throw unsupported("Only stored or ordinary 32 KiB XPRESS-Huffman/LZX WIM resources are supported.");
  }
  if (view.getUint16(40, true) !== 1 || view.getUint16(42, true) !== 1) {
    throw unsupported("Split WIM parts require a separate profile.");
  }
  const count = view.getUint32(44, true);
  assertAtMost(count, policy.images, "WIM images");
  if (!count) throw unsupported("This WIM profile requires at least one image.");
  const table = extent(view, 48, size),
    xml = extent(view, 72, size),
    boot = extent(view, 96, size, compressedProfile),
    integrity = extent(view, 124, size);
  const bootIndex = view.getUint32(120, true);
  if (bootIndex > count || (!bootIndex && boot.size)) throw invalid("WIM boot metadata index is inconsistent.");
  assertAtMost(table.size, policy.table, "WIM table bytes");
  assertAtMost(xml.size, policy.xml, "WIM XML bytes");
  if (table.size % 50) throw invalid("WIM blob table is not a multiple of 50 bytes.");
  assertAtMost(table.size / 50, policy.resources, "WIM resources");
  assertAtMost(table.size / 50 * 256, policy.index, "WIM resource index bytes");
  opening.work.decoded(table.size + xml.size);
  const tableBytes = await opening.collect(table.offset, table.size), tableView = new DataView(tableBytes.buffer);
  const resources: WimResourceType[] = [], metadata: number[] = [], hashes = new Map<string, number>();
  for (let offset = 0; offset < table.size; offset += 50) {
    const item = extent(tableView, offset, size, compressedProfile),
      sha1 = hex(tableBytes.subarray(offset + 30, offset + 50));
    if (tableView.getUint16(offset + 24, true) !== 1) throw unsupported("WIM resource references another part.");
    if (sha1 === "0".repeat(40) || !item.size || !item.decoded) {
      throw invalid("WIM blob table contains an empty hash/resource.");
    }
    const resource: WimResourceType = Object.freeze({
      id: resources.length,
      kind: item.flags & 2 ? "metadata" : "data",
      offset: item.offset,
      size: item.decoded,
      storedSize: item.size,
      compression: item.flags & 4 ? compression : "stored",
      sha1,
      references: tableView.getUint32(offset + 26, true),
    });
    if (resource.kind === "metadata") metadata.push(resource.id);
    else {
      if (hashes.has(sha1)) throw invalid("Ambiguous duplicate WIM data hash.");
      hashes.set(sha1, resource.id);
    }
    resources.push(resource);
  }
  if (metadata.length !== count) throw invalid("WIM image count disagrees with metadata resources.");
  if (bootIndex) {
    const resource = resources[metadata[bootIndex - 1]!]!;
    if (
      resource.offset !== boot.offset || resource.storedSize !== boot.size || resource.size !== boot.decoded ||
      resource.compression !== (boot.flags & 4 ? compression : "stored") || !(boot.flags & 2)
    ) {
      throw invalid("WIM boot metadata differs from indexed image.");
    }
  }
  const xmlBytes = await opening.collect(xml.offset, xml.size);
  if (xmlBytes.length % 2) throw invalid("WIM XML must contain complete UTF16LE units.");
  const text = new TextDecoder("utf-16le", { fatal: true }).decode(xmlBytes);
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw unsupported("WIM XML DTD/entity declarations are forbidden.");
  let tokens = 0;
  for (const char of text) if (char === "<") assertAtMost(++tokens, 20000, "WIM XML tokens");
  const root = parseXmlRoot(text);
  if (root.name.raw !== "WIM") throw invalid("WIM XML root is missing.");
  const nodes = [root];
  while (nodes.length) {
    const node = nodes.pop()!;
    if (
      node.name.raw.includes(":") || Object.keys(node.attributes).some((key) => key.includes(":") || key === "xmlns")
    ) throw unsupported("WIM XML namespaces are unsupported.");
    for (const child of node.children) if (child.type === "element") nodes.push(child);
  }
  const imageNodes = children(root, "IMAGE");
  if (imageNodes.length !== count) throw invalid("WIM XML image count disagrees with header.");
  const names = new Map<number, string>();
  for (const node of imageNodes) {
    const indexText = node.attributes.INDEX;
    if (!indexText || !/^[1-9][0-9]*$/.test(indexText)) throw invalid("WIM XML image index is invalid.");
    const index = Number(indexText);
    if (!Number.isSafeInteger(index) || index > count || names.has(index)) {
      throw invalid("WIM XML image indices are ambiguous.");
    }
    names.set(index, scalar(node, "NAME") ?? "");
  }
  const images: WimImageType[] = metadata.map((id, ordinal) =>
    Object.freeze({
      index: ordinal + 1,
      metadata: id,
      ...(names.get(ordinal + 1) ? { name: names.get(ordinal + 1)! } : {}),
    })
  );
  return Object.freeze(
    new Archive({
      source,
      options,
      reserve,
      digest,
      policy,
      profile: lzx ? "lzx-32k-1.13" : xpress ? "xpress-huffman-32k-1.13" : "uncompressed-1.13",
      resources,
      images,
      hashes,
      integrity: integrity.size ? "present-unverified" : "absent",
      work: opening.work.inspect(),
    }),
  );
}

export type {
  WimArchive,
  WimEntryType,
  WimImageOptionsType,
  WimImageType,
  WimImageView,
  WimOpenOptionsType,
  WimReadOptionsType,
  WimReadType,
  WimResourceType,
  WimStreamType,
} from "./types.ts";
