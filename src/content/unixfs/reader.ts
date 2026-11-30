/** Verified block loads, file range walks and HAMT lookups that every node of one opened UnixFS tree shares. @module */
import { assertAtMost, createFormatLedger } from "../../format/budget.ts";
import { isBytes, toView } from "../../bytes.ts";
import { parseCid } from "../cid.ts";
import { assertExtent } from "../../source.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type {
  UnixfsBlockReaderType,
  UnixfsCallOptionsType,
  UnixfsLinkType,
  UnixfsListingType,
  UnixfsReadOptionsType,
  UnixfsReadType,
} from "./types.ts";
import { nameHash, node, shard } from "./block.ts";
import { invalid, signals, unsupported, Work } from "./work.ts";
import type { NodeType, PolicyType } from "./work.ts";

/**
 * The block reader, hash function and limits of one `openUnixfs` call.
 *
 * Every node that the call returns, and every node that a later `open()` returns, keeps the same reader. Each call
 * still creates its own {@link Work}, so caches and counters stay per call; the reader only holds what does not
 * change after the open call.
 */
export class Reader {
  readonly policy: PolicyType;
  /** True when the caller named the `kubo-fanout-256` HAMT profile. */
  readonly hamt: boolean;
  /** The open signal. Every call also stops when it aborts. */
  readonly signal: AbortSignal | undefined;
  readonly #readBlock: UnixfsBlockReaderType;
  readonly #digest: SubtleCrypto["digest"];

  constructor(
    readBlock: UnixfsBlockReaderType,
    digest: SubtleCrypto["digest"],
    policy: PolicyType,
    hamt: boolean,
    signal: AbortSignal | undefined,
  ) {
    this.#readBlock = readBlock;
    this.#digest = digest;
    this.policy = policy;
    this.hamt = hamt;
    this.signal = signal;
  }

  /** Creates the work owner of one call. It charges every ancestor ledger and the call's own ledgers. */
  context(
    ancestors: readonly FormatLedger[],
    call: UnixfsCallOptionsType,
    parentSignal: AbortSignal | undefined,
  ): Work {
    return new Work(
      [...ancestors, createFormatLedger(call), ...(call.ledger ? [call.ledger] : [])],
      this.policy,
      signals(this.signal, parentSignal, call.signal),
    );
  }

  /** Loads one block, checks it against its SHA-256 CID and decodes it. A block seen before in this call is reused. */
  async load(cid: string, work: Work, depth: number): Promise<NodeType> {
    const policy = this.policy;
    work.step();
    assertAtMost(depth, policy.depth, `UnixFS ${"depth"}`);
    assertAtMost(1, policy.nodes - work.used.nodes, `UnixFS ${"nodes"}`);
    work.used.nodes++;
    const cached = work.cache.get(cid);
    if (cached) {
      work.used.cacheHits++;
      return cached;
    }
    const parsed = parseCid(cid);
    if (parsed.hashCode !== 0x12 || parsed.digest.length !== 32 || (parsed.codec !== 0x55 && parsed.codec !== 0x70)) {
      throw unsupported("only SHA2-256 raw and DAG-PB blocks are supported");
    }
    work.charge("requests", 1);
    const incoming = await this.#readBlock(parsed.id, {
      maxBytes: policy.block,
      ...(work.signal ? { signal: work.signal } : {}),
    });
    work.signal?.throwIfAborted();
    if (!isBytes(incoming)) throw invalid("block reader returned a non-native byte view");
    const view = toView(incoming);
    assertAtMost(view.length, policy.block, `UnixFS ${"serialized block bytes"}`);
    // Callback allocation has already happened. Admit all owned copies and hash work before allocating any of them.
    work.charge("sourceBytes", view.length);
    work.charge("decodedBytes", view.length * 2);
    const bytes = new Uint8Array(view);
    const hash = new Uint8Array(await this.#digest("SHA-256", new Uint8Array(bytes).buffer));
    work.signal?.throwIfAborted();
    if (hash.length !== 32 || hash.some((byte, index) => byte !== parsed.digest[index])) {
      throw invalid("CID block digest mismatch");
    }
    work.index(128);
    const result = node(parsed.id, bytes, parsed.codec, work, this.hamt);
    if (bytes.length <= policy.cache - work.used.cacheBytes) {
      work.cache.set(parsed.id, result);
      work.used.cacheBytes += bytes.length;
    }
    return result;
  }

  /** Each edge validates the fetched child's actual logical size, including cached shared children. */
  async walk(
    current: NodeType,
    offset: number,
    length: number,
    whole: boolean,
    work: Work,
    depth: number,
    output: Uint8Array | undefined,
    destination = 0,
  ): Promise<void> {
    work.step();
    assertAtMost(depth, this.policy.depth, `UnixFS ${"depth"}`);
    if (current.kind !== "file") throw invalid("File child is not a raw or DAG-PB File");
    if (!whole && !length) return;
    const end = offset + length, inlineEnd = Math.min(end, current.data.length);
    if (offset < inlineEnd && output) output.set(current.data.subarray(offset, inlineEnd), destination);
    // Logical offsets are computed while validating the complete local header. No child fetch is needed to seek.
    let first = 0, last = current.links.length;
    if (!whole) {
      while (first < last) {
        work.step();
        const middle = Math.floor((first + last) / 2), item = current.links[middle]!;
        if (item.offset! + item.size! <= offset) first = middle + 1;
        else last = middle;
      }
    }
    for (let index = whole ? 0 : first; index < current.links.length; index++) {
      const item = current.links[index]!, at = item.offset!, size = item.size!, next = at + size;
      if (!whole && at >= end) break;
      work.edge();
      if (whole || (size && next > offset)) {
        const child = await this.load(item.cid, work, depth + 1);
        if (child.kind !== "file" || child.size !== size) {
          throw invalid("fetched File child type or logical size disagrees with parent blocksizes");
        }
        const start = Math.max(at, offset), stop = Math.min(next, end), count = Math.max(0, stop - start);
        await this.walk(
          child,
          Math.max(0, start - at),
          count,
          whole,
          work,
          depth + 1,
          output,
          destination + Math.max(0, start - offset),
        );
      }
    }
    work.signal?.throwIfAborted();
  }

  /** Reads a byte range of a file into one buffer, loading only the branches that cover the range. */
  async read(
    current: NodeType,
    depth: number,
    ancestors: readonly FormatLedger[],
    parentSignal: AbortSignal | undefined,
    call: UnixfsReadOptionsType,
  ): Promise<UnixfsReadType> {
    call = { ...call };
    const offset = call.offset ?? 0, length = call.length ?? current.size - offset;
    assertExtent(current.size, offset, length);
    assertAtMost(length, 16777216, `UnixFS ${"buffered output bytes"}`);
    const work = this.context(ancestors, call, parentSignal);
    work.charge("outputBytes", length);
    const bytes = new Uint8Array(length);
    await this.walk(current, offset, length, false, work, depth, bytes);
    return { bytes, integrity: "sha2-256-blocks", scope: "selected-file-range", work: work.inspect() };
  }

  /** Follow one hash route. A missing unselected shard cannot affect this selected lookup. */
  async lookup(root: NodeType, name: string, depth: number, work: Work): Promise<{ node: NodeType; depth: number }> {
    const hash = nameHash(name, work), path: number[] = [];
    let current = root;
    while (true) {
      shard(current, path, work);
      const bucket = hash[path.length]!;
      let low = 0, high = current.links.length;
      while (low < high) {
        work.step();
        const middle = low + ((high - low) >> 1);
        if (Number.parseInt(current.links[middle]!.name.slice(0, 2), 16) < bucket) low = middle + 1;
        else high = middle;
      }
      const entry = current.links[low];
      if (!entry || Number.parseInt(entry.name.slice(0, 2), 16) !== bucket) {
        throw invalid("literal HAMT name is absent on its route");
      }
      if (entry.name.length > 2 && entry.name.slice(2) !== name) {
        throw invalid("literal HAMT name is absent on its route");
      }
      work.edge();
      const child = await this.load(entry.cid, work, ++depth);
      if (entry.name.length > 2) {
        if (child.kind === "hamt-directory") shard(child, [], work);
        return { node: child, depth };
      }
      path.push(bucket); // At most seven numbers: shard() refuses an eighth internal edge before I/O.
      current = child;
    }
  }

  /** Materialize only directory entries. Child file blocks are deliberately never acquired. */
  async listing(current: NodeType, depth: number, work: Work): Promise<UnixfsListingType> {
    const entries: UnixfsLinkType[] = [], names = new Set<string>(), policy = this.policy;
    const visit = async (current: NodeType, depth: number, path: readonly number[]): Promise<void> => {
      shard(current, path, work);
      for (const entry of current.links) {
        work.edge();
        if (entry.name.length === 2) {
          work.index(64); // Bounded path-array and recursive-frame estimate, before creating either.
          const child = await this.load(entry.cid, work, depth + 1);
          await visit(child, depth + 1, [...path, Number.parseInt(entry.name, 16)]);
        } else {
          assertAtMost(1, policy.entries - entries.length, `UnixFS ${"directory entries"}`);
          work.index(128 + entry.name.length * 2 + entry.cid.length * 2);
          const name = entry.name.slice(2);
          if (names.has(name)) throw invalid("duplicate HAMT directory name");
          names.add(name);
          entries.push(
            Object.freeze({ name, cid: entry.cid, ...(entry.tsize === undefined ? {} : { tsize: entry.tsize }) }),
          );
          work.used.directoryEntries++;
        }
      }
    };
    await visit(current, depth, []);
    work.signal?.throwIfAborted();
    return Object.freeze({
      entries: Object.freeze(entries),
      integrity: "sha2-256-blocks",
      scope: "complete-directory-links",
      profile: "kubo-fanout-256",
      work: Object.freeze(work.inspect()),
    });
  }
}
