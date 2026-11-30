/** Index of one WIM image: the security block and the dentry tree. @module */
import { assertAtMost } from "../../format/budget.ts";
import { assertExtent } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { hex } from "../../bytes.ts";
import type { WimEntryType, WimResourceType, WimStreamType } from "./types.ts";
import { wide } from "./parse.ts";

/** Resolved `image()` limits; see `WimImageOptionsType` for each default. */
export interface LimitsType {
  readonly entries: number;
  readonly depth: number;
  readonly streams: number;
  readonly security: number;
  readonly name: number;
  readonly path: number;
  readonly index: number;
}

/**
 * State of one directory-tree walk.
 *
 * `occupied` marks each 8-byte unit of the metadata resource that a record owns. A unit that two records claim means
 * that records overlap or that a subdirectory offset points back into the tree, so the walk fails instead of looping.
 */
interface WalkType {
  readonly bytes: Uint8Array;
  readonly view: DataView;
  readonly occupied: Uint8Array;
}

/** Every dentry, extra stream and list sentinel owns disjoint aligned metadata units. */
function claim(walk: WalkType, offset: number, length: number): void {
  if (offset % 8 || length % 8) throw invalid("WIM metadata record is not 8-byte aligned.");
  assertExtent(walk.bytes.length, offset, length);
  for (let at = offset / 8; at < (offset + length) / 8; at++) {
    if (walk.occupied[at]) throw invalid("WIM metadata entries overlap or form a cycle.");
    walk.occupied[at] = 1;
  }
}

/** Decodes a NUL-terminated UTF-16LE name that must end before `ceiling`. */
function nameOf(walk: WalkType, offset: number, length: number, ceiling: number): string {
  if (length % 2 || offset + length + (length ? 2 : 0) > ceiling) {
    throw invalid("WIM UTF16 name extent is invalid.");
  }
  if (length && walk.view.getUint16(offset + length, true) !== 0) throw invalid("WIM name terminator is missing.");
  return new TextDecoder("utf-16le", { fatal: true, ignoreBOM: true }).decode(
    walk.bytes.subarray(offset, offset + length),
  );
}

/** Reads the security block and walks the dentry tree of a decoded metadata resource. */
export function indexImage(
  bytes: Uint8Array,
  limits: LimitsType,
  hashes: ReadonlyMap<string, number>,
  resources: readonly WimResourceType[],
): WimEntryType[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 8) throw invalid("WIM security block is truncated.");
  const declared = view.getUint32(0, true),
    securityCount = view.getUint32(4, true),
    end = declared === 0 ? 8 : Math.ceil(declared / 8) * 8;
  assertAtMost(securityCount, limits.security, "WIM security descriptors");
  assertExtent(bytes.length, 0, end);
  if (8 + securityCount * 8 > end) throw invalid("WIM security descriptor table exceeds its block.");
  let used = 8 + securityCount * 8;
  for (let at = 0; at < securityCount; at++) {
    const length = wide(view, 8 + at * 8);
    if (length > end - used) throw invalid("WIM security descriptor exceeds block.");
    used += length;
  }
  if (end - used > 7) throw invalid("WIM security block has unexplained bytes.");
  let indexBytes = Math.ceil(bytes.length / 8);
  assertAtMost(indexBytes, limits.index, "WIM retained index");
  const walk: WalkType = { bytes, view, occupied: new Uint8Array(indexBytes) };
  claim(walk, 0, end);
  const entries: WimEntryType[] = [], paths = new Set<string>();
  const lists: { offset: number; parent: string; depth: number; root: boolean }[] = [{
    offset: end,
    parent: "",
    depth: 0,
    root: true,
  }];
  while (lists.length) {
    const list = lists.pop()!;
    assertAtMost(list.depth, limits.depth, "WIM directory depth");
    let at = list.offset;
    while (true) {
      assertExtent(bytes.length, at, 8);
      const length = wide(view, at);
      if (length === 0) {
        if (list.root) throw invalid("WIM root dentry is missing.");
        claim(walk, at, 8);
        break;
      }
      if (length < 102 || length % 8) throw invalid("WIM dentry length is invalid.");
      claim(walk, at, length);
      assertAtMost(entries.length + 1, limits.entries, "WIM entries");
      const attributes = view.getUint32(at + 8, true),
        security = view.getUint32(at + 12, true),
        subdir = wide(view, at + 16),
        sha1 = hex(bytes.subarray(at + 64, at + 84)),
        hardlink = view.getBigUint64(at + 88, true).toString();
      if (security !== 0xffffffff && security >= securityCount) {
        throw invalid("WIM security descriptor index is invalid.");
      }
      const streamCount = view.getUint16(at + 96, true),
        shortLength = view.getUint16(at + 98, true),
        nameLength = view.getUint16(at + 100, true);
      assertAtMost(streamCount, limits.streams, "WIM extra streams");
      assertAtMost(nameLength, limits.name, "WIM name bytes");
      assertAtMost(shortLength, limits.name, "WIM short-name bytes");
      const name = nameOf(walk, at + 102, nameLength, at + length);
      nameOf(walk, at + 102 + nameLength + (nameLength ? 2 : 0), shortLength, at + length);
      if (
        list.root ? name !== "" : !name || name === "." || name === ".." || Array.from(name).some((part) => {
          const code = part.codePointAt(0)!;
          return code < 32 || code === 127 || code === 47 || code === 92;
        })
      ) throw unsupported("Unsafe or noncanonical WIM path component.");
      assertAtMost(list.parent.length + (list.parent ? 1 : 0) + name.length, limits.path, "WIM full path length");
      const path = list.parent ? `${list.parent}/${name}` : name;
      assertAtMost(path.length, limits.path, "WIM full path length");
      if (paths.has(path)) throw invalid("Duplicate WIM exact logical path.");
      paths.add(path);
      indexBytes += 256 + path.length * 2 + streamCount * 128;
      assertAtMost(indexBytes, limits.index, "WIM retained index");
      const type = attributes & 0x400
        ? "reparse"
        : attributes & 0x4000
        ? "encrypted"
        : attributes & 0x10
        ? "directory"
        : "file";
      if (list.root && type !== "directory") throw invalid("WIM root is not a directory.");
      if (subdir && type !== "directory") {
        throw unsupported("WIM non-directory/reparse entry declares child traversal.");
      }
      const resource = sha1 === "0".repeat(40) ? undefined : hashes.get(sha1);
      if (sha1 !== "0".repeat(40) && resource === undefined) {
        throw invalid("WIM dentry references a missing resource.");
      }
      at += length;
      const streams: WimStreamType[] = [];
      const streamNames = new Set<string>();
      for (let ordinal = 0; ordinal < streamCount; ordinal++) {
        assertExtent(bytes.length, at, 38);
        const length = wide(view, at), namedLength = view.getUint16(at + 36, true);
        if (length < 38 || length % 8) throw invalid("WIM extra stream length is invalid.");
        claim(walk, at, length);
        assertAtMost(namedLength, limits.name, "WIM stream-name bytes");
        indexBytes += namedLength;
        assertAtMost(indexBytes, limits.index, "WIM retained index");
        const streamName = nameOf(walk, at + 38, namedLength, at + length),
          streamHash = hex(bytes.subarray(at + 16, at + 36));
        if (streamNames.has(streamName)) throw invalid("Duplicate WIM extra stream name.");
        streamNames.add(streamName);
        if (streamHash !== "0".repeat(40) && !hashes.has(streamHash)) {
          throw invalid("WIM extra stream references a missing resource.");
        }
        streams.push(Object.freeze({ name: streamName, sha1: streamHash }));
        at += length;
      }
      entries.push(
        Object.freeze({
          id: entries.length,
          path,
          type,
          attributes,
          security: security === 0xffffffff ? null : security,
          sha1,
          ...(resource === undefined ? {} : { resource }),
          size: resource === undefined ? 0 : resources[resource]!.size,
          hardlink,
          streams: Object.freeze(streams),
        }),
      );
      if (subdir) lists.push({ offset: subdir, parent: path, depth: list.depth + 1, root: false });
      if (list.root) break;
    }
  }
  return entries;
}
