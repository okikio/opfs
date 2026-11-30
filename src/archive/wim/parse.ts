/** Small WIM field readers shared by the header, image and chunk code. @module */
import type { XmlElement } from "@std/xml/types";
import { assertExtent } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";

/** Location and sizes of one resource from a resource header. */
export interface ExtentType {
  readonly offset: number;
  readonly size: number;
  readonly flags: number;
  readonly decoded: number;
}

/** Parent cancellation authority cannot be replaced by a fresh narrower-operation signal. */
export function signals(...values: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = values.filter((value): value is AbortSignal => value !== undefined);
  return present.length > 1 ? AbortSignal.any(present) : present[0];
}

/** Reads a little-endian 64-bit integer and fails when it is not a safe integer. */
export function wide(view: DataView, offset: number): number {
  const value = view.getBigUint64(offset, true);
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw unsupported("WIM extent exceeds exact JavaScript integers.");
  return Number(value);
}

/** The first seven bytes are a 56-bit stored size, followed by flags, not a single 64-bit size. */
export function extent(view: DataView, offset: number, sourceSize: number, compressed = false): ExtentType {
  const word = view.getBigUint64(offset, true), stored = word & 0xffffffffffffffn;
  if (stored > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw unsupported("WIM resource size exceeds exact JavaScript integers.");
  }
  const size = Number(stored),
    flags = Number(word >> 56n),
    at = wide(view, offset + 8),
    decoded = wide(view, offset + 16);
  if (flags & ~(compressed ? 6 : 2)) throw unsupported("This WIM resource encoding is outside the selected profile.");
  if (!(flags & 4) && size !== decoded) throw invalid("Uncompressed WIM resource lengths disagree.");
  assertExtent(sourceSize, at, size);
  if (size && at < 208) throw invalid("WIM resource overlaps the fixed header.");
  return { offset: at, size, flags, decoded };
}

/** Returns the child elements with the given name. */
export function children(node: XmlElement, name: string): XmlElement[] {
  return node.children.filter((part): part is XmlElement => part.type === "element" && part.name.raw === name);
}

/** Returns the text of the one child element with the given name, or `undefined` when there is none. */
export function scalar(node: XmlElement, name: string): string | undefined {
  const found = children(node, name);
  if (found.length > 1) throw invalid(`Duplicate WIM XML ${name}.`);
  const child = found[0];
  if (!child) return undefined;
  if (child.children.some((part) => part.type === "element")) throw invalid("Nested WIM XML scalar.");
  return child.children.map((part) => part.type === "text" || part.type === "cdata" ? part.text : "").join("");
}

/** Resolved open limits; see the `max*` fields of `WimOpenOptionsType` for each default. */
export interface PolicyType {
  readonly images: number;
  readonly resources: number;
  readonly index: number;
  readonly table: number;
  readonly xml: number;
  readonly verify: number;
  readonly chunkTable: number;
  readonly chunks: number;
  readonly steps: number;
  readonly lzxChunks: number;
  readonly lzxSteps: number;
  readonly lzxBlocks: number;
}
