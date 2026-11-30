/** Bounded classic HDF5 root links and selected contiguous numeric values. @module */
import { resolveLimit } from "../../integer.ts";
import { assertAtMost, assertInteger, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { Hdf5File, Hdf5LinkType, Hdf5OpenOptionsType } from "./types.ts";
import { Root } from "./file.ts";
import { single, Store } from "./store.ts";
import { address, authority, compare, required, signature, zero } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Open finite legacy metadata without following links or acquiring host resources. */
export async function openHdf5(input: ByteSource, inputOptions: Hdf5OpenOptionsType): Promise<Hdf5File> {
  const options = { ...inputOptions };
  if (options.profile !== "classic-contiguous") {
    throw new TypeError("Select the classic-contiguous HDF5 profile explicitly.");
  }
  const { size, identity, stability } = input;
  const read = input.read.bind(input);
  assertInteger(size, "HDF5 source size");
  if (identity !== undefined && (typeof identity !== "string" || identity.length === 0)) {
    throw new TypeError("HDF5 source identity must be nonempty.");
  }
  if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
    throw new TypeError("Unknown HDF5 source stability.");
  }
  if (stability === undefined && !options.allowUnverifiedSource) {
    throw unsupported(
      "HDF5 metadata/range composition requires stable source evidence or explicit allowUnverifiedSource.",
    );
  }
  const policy = {
    metadata: resolveLimit(options.maxMetadataBytes, 4 * 1024 * 1024, 16 * 1024 * 1024, "HDF5 metadata bytes"),
    links: resolveLimit(options.maxLinks, 4096, 65536, "HDF5 links"),
    nodes: resolveLimit(options.maxNodes, 4096, 16384, "HDF5 nodes"),
    messages: resolveLimit(options.maxMessages, 16384, 65536, "HDF5 messages"),
    depth: resolveLimit(options.maxDepth, 16, 64, "HDF5 continuation depth"),
    rank: resolveLimit(options.maxRank, 16, 32, "HDF5 rank"),
    name: resolveLimit(options.maxNameBytes, 4096, 65536, "HDF5 name bytes"),
    elements: resolveLimit(options.maxElements, 1048576, 4194304, "HDF5 selected elements"),
    read: resolveLimit(options.maxReadBytes, 8 * 1024 * 1024, 32 * 1024 * 1024, "HDF5 selected bytes"),
  };
  const opening = authority(options);
  const store = new Store(read, size, policy), lifetime = store.lifetime;
  const header = await store.meta(opening, lifetime, 0, 96);
  const hd = createView(header);
  if (![137, 72, 68, 70, 13, 10, 26, 10].every((n, i) => header[i] === n)) {
    throw invalid("HDF5 signature is absent at byte zero; user blocks are outside this profile.");
  }
  if (header[8] !== 0) throw unsupported("HDF5 profile requires superblock version zero.");
  if (header[9] !== 0 || header[10] !== 0 || header[12] !== 0 || header[13] !== 8 || header[14] !== 8) {
    throw unsupported("HDF5 profile requires classic metadata versions and eight-byte addresses/lengths.");
  }
  zero(header.subarray(11, 12), "superblock");
  zero(header.subarray(15, 16), "superblock");
  if (required(hd, 24) !== 0 || address(hd, 48) !== undefined) {
    throw unsupported("HDF5 rebased files and driver information are outside this profile.");
  }
  store.end = required(hd, 40);
  if (store.end < 96 || store.end > size) throw invalid("HDF5 declared end of allocation exceeds source or header.");
  if (hd.getUint32(20, true) !== 0) throw unsupported("HDF5 live/consistency flags are outside this snapshot profile.");
  const leafK = hd.getUint16(16, true), internalK = hd.getUint16(18, true);
  if (!leafK || !internalK) throw invalid("HDF5 group fanout must be nonzero.");
  const root = required(hd, 64);
  const rootMessages = await store.messages(opening, lifetime, root);
  const symbol = single(rootMessages, 17)!;
  if (symbol.length !== 16) throw invalid("HDF5 symbol-table message size is invalid.");
  const symbolView = createView(symbol), treeAddress = required(symbolView, 0), heapAddress = required(symbolView, 8);
  zero(header.subarray(76, 80), "root symbol entry");
  if (hd.getBigUint64(56, true) !== 0n) throw invalid("HDF5 root symbol name offset is not zero.");
  const rootCache = hd.getUint32(72, true);
  if (rootCache !== 0 && rootCache !== 1) {
    throw unsupported("HDF5 root symbol cache type is outside this group profile.");
  }
  if (rootCache === 1 && (required(hd, 80) !== treeAddress || required(hd, 88) !== heapAddress)) {
    throw invalid("HDF5 cached root tree/heap disagrees with its symbol-table message.");
  }
  store.node(lifetime);
  const heapPrefix = await store.meta(opening, lifetime, heapAddress, 32), hp = createView(heapPrefix);
  if (!signature(heapPrefix, "HEAP") || heapPrefix[4] !== 0) {
    throw unsupported("HDF5 profile requires version-zero local heaps.");
  }
  zero(heapPrefix.subarray(5, 8), "local heap");
  const heapSize = toSafeInteger(hp.getBigUint64(8, true), "HDF5 heap size");
  const heap = await store.meta(opening, lifetime, required(hp, 24), heapSize);
  function text(offset: number, literal: boolean): { name: string; bytes: Uint8Array } {
    if (offset >= heap.length) throw invalid("HDF5 heap string offset is outside heap.");
    let stop = offset;
    while (stop < heap.length && heap[stop] !== 0) {
      assertAtMost(stop - offset + 1, policy.name, "HDF5 name bytes");
      stop++;
    }
    if (stop === heap.length) throw invalid("HDF5 heap string is unterminated.");
    const bytes = heap.subarray(offset, stop);
    let name: string;
    try {
      name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw invalid("HDF5 name is not valid UTF-8.");
    }
    if (literal && (!name || name === "." || name === ".." || name.includes("/"))) {
      throw unsupported("HDF5 root name is outside the literal direct-link profile.");
    }
    return { name, bytes };
  }
  store.node(lifetime);
  const treePrefix = await store.meta(opening, lifetime, treeAddress, 24), tp = createView(treePrefix);
  if (!signature(treePrefix, "TREE") || treePrefix[4] !== 0) {
    throw unsupported("HDF5 profile requires a classic group B-tree.");
  }
  if (treePrefix[5] !== 0) throw unsupported("HDF5 profile supports only a level-zero root B-tree.");
  if (address(tp, 8) !== undefined || address(tp, 16) !== undefined) {
    throw invalid("HDF5 root B-tree cannot have siblings.");
  }
  const children = tp.getUint16(6, true);
  if (children > 2 * internalK) throw invalid("HDF5 root B-tree child count exceeds fanout.");
  assertAtMost(children, policy.nodes, "HDF5 root children");
  const tree = await store.meta(opening, lifetime, treeAddress + 24, 8 + children * 16), tv = createView(tree);
  const links: Hdf5LinkType[] = [];
  let retained = 0;
  function retain(nameBytes: number, targetBytes = 0): void {
    retained += 128 + nameBytes * 3 + targetBytes * 2;
    assertAtMost(retained, policy.metadata, "HDF5 retained link metadata bytes");
  }
  const childSeen = new Set<number>();
  let previous: Uint8Array | undefined;
  for (let child = 0; child < children; child++) {
    const lower = text(toSafeInteger(tv.getBigUint64(child * 16, true), "HDF5 B-tree key"), false).bytes;
    const upper = text(toSafeInteger(tv.getBigUint64(child * 16 + 16, true), "HDF5 B-tree key"), false).bytes;
    if ((child === 0 && lower.length !== 0) || (previous && compare(previous, lower) !== 0)) {
      throw invalid("HDF5 root B-tree boundary keys disagree.");
    }
    const offset = required(tv, child * 16 + 8);
    if (childSeen.has(offset)) throw invalid("Duplicate HDF5 root child pointer.");
    childSeen.add(offset);
    store.node(lifetime);
    const prefix = await store.meta(opening, lifetime, offset, 8), pv = createView(prefix);
    if (!signature(prefix, "SNOD") || prefix[4] !== 1) {
      throw unsupported("HDF5 profile requires version-one symbol nodes.");
    }
    zero(prefix.subarray(5, 6), "symbol node");
    const n = pv.getUint16(6, true);
    if (n === 0 || n > 2 * leafK) throw invalid("HDF5 symbol-node count exceeds fanout or is zero.");
    store.count(lifetime, "links", n, policy.links);
    const entries = await store.meta(opening, lifetime, offset + 8, n * 40);
    let last = lower;
    for (let i = 0; i < n; i++) {
      const entry = entries.subarray(i * 40, (i + 1) * 40), v = createView(entry);
      const named = text(toSafeInteger(v.getBigUint64(0, true), "HDF5 name offset"), true);
      if (compare(last, named.bytes) >= 0) throw invalid("HDF5 root links are duplicate or unsorted.");
      last = named.bytes;
      zero(entry.subarray(20, 24), "symbol entry");
      const cache = v.getUint32(16, true), objectAddress = address(v, 8);
      if (cache === 2) {
        if (objectAddress !== undefined) throw invalid("HDF5 soft link has an object address.");
        const targetText = text(v.getUint32(24, true), false);
        retain(named.bytes.length, targetText.bytes.length);
        const target = targetText.name;
        links.push(Object.freeze({ name: named.name, nameBytes: new Uint8Array(named.bytes), kind: "soft", target }));
      } else if (cache === 0 || cache === 1) {
        retain(named.bytes.length);
        if (objectAddress === undefined) throw invalid("HDF5 hard link lacks an object address.");
        links.push(
          Object.freeze({ name: named.name, nameBytes: new Uint8Array(named.bytes), kind: "hard", objectAddress }),
        );
      } else throw unsupported("HDF5 symbol cache type is outside this profile.");
    }
    if (compare(last, upper) !== 0) throw invalid("HDF5 root B-tree upper key differs from its last link.");
    previous = upper;
  }
  opening.signal?.throwIfAborted();
  return Object.freeze(new Root({ store, opening, links, source: { identity, stability } }));
}

export type {
  Hdf5CallOptionsType,
  Hdf5Dataset,
  Hdf5DatatypeType,
  Hdf5File,
  Hdf5LinkType,
  Hdf5OpenOptionsType,
  Hdf5ReadOptionsType,
  Hdf5ReadType,
  Hdf5ValuesType,
  Hdf5WorkType,
} from "./types.ts";
