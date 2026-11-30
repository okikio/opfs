/** Checked source reads and object-header walks for one opened HDF5 file. @module */
import { assertAtMost } from "../../format/budget.ts";
import { isBytes, toView } from "../../bytes.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { toSafeInteger } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import { createView } from "../../format/field.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import { charge, fresh, required, zero } from "./work.ts";
import type { AuthorityType, WorkType } from "./work.ts";

/** The open limits that later dataset calls still enforce. */
export interface PolicyType {
  readonly metadata: number;
  readonly links: number;
  readonly nodes: number;
  readonly messages: number;
  readonly depth: number;
  readonly rank: number;
  readonly name: number;
  readonly elements: number;
  readonly read: number;
}

/** One object-header message: its type and body. */
export interface MessageType {
  readonly type: number;
  readonly bytes: Uint8Array;
}

/**
 * The source, limits and lifetime counters of one opened file.
 *
 * Every metadata read, dataset read and payload source read goes through one store, so the lifetime counters and
 * limits cover the whole file, not one call. `end` starts at the source size and narrows to the superblock's end of
 * allocation once the open call has read it.
 */
export class Store {
  readonly policy: PolicyType;
  /** Work of the open call and of every later call. */
  readonly lifetime: WorkType = fresh();
  /** The end of allocation. Reads past it fail. */
  end: number;
  readonly #read: ByteSource["read"];

  constructor(read: ByteSource["read"], size: number, policy: PolicyType) {
    this.#read = read;
    this.end = size;
    this.policy = policy;
  }

  /** Counts structural work against both the call and the file lifetime, and fails past the lifetime limit. */
  count(work: WorkType, key: "metadataBytes" | "nodes" | "messages" | "links", n: number, max: number): void {
    assertAtMost(this.lifetime[key] + n, max, `HDF5 ${key}`);
    this.lifetime[key] += n;
    if (work !== this.lifetime) work[key] += n;
  }

  /** Charges the call's owners and adds the work to the lifetime counters. */
  reserve(auth: AuthorityType, work: WorkType, kind: keyof FormatWorkType, n: number): void {
    charge(auth, work, kind, n);
    if (work !== this.lifetime) this.lifetime[kind] += n;
  }

  /** Admission precedes buffers and provider callbacks. Callbacks can allocate internally; that is borrowed authority. */
  plan(auth: AuthorityType, work: WorkType, offset: number, length: number, decoded: boolean, output: boolean): void {
    auth.signal?.throwIfAborted();
    assertExtent(this.end, offset, length);
    this.reserve(auth, work, "sourceBytes", length);
    this.reserve(auth, work, "requests", Math.ceil(length / 65536));
    if (decoded) this.reserve(auth, work, "decodedBytes", length);
    if (output) this.reserve(auth, work, "outputBytes", length);
    auth.signal?.throwIfAborted();
  }

  /** Reads an admitted extent in 64 KiB parts and copies each part before the next callback. */
  async collect(auth: AuthorityType, offset: number, length: number): Promise<Uint8Array> {
    const out = new Uint8Array(length);
    for (let at = 0; at < length; at += 65536) {
      auth.signal?.throwIfAborted();
      const n = Math.min(65536, length - at);
      const next = await this.#read(offset + at, n, auth.signal ? { signal: auth.signal } : {});
      auth.signal?.throwIfAborted();
      if (!isBytes(next)) throw invalid("HDF5 source returned non-bytes.");
      const bytes = toView(next);
      if (bytes.byteLength !== n) throw invalid("HDF5 source did not return the exact requested extent.");
      out.set(bytes, at);
    }
    return out;
  }

  /** Reads metadata after counting it against the retained metadata limit. */
  async meta(auth: AuthorityType, work: WorkType, offset: number, length: number): Promise<Uint8Array> {
    this.count(work, "metadataBytes", length, this.policy.metadata);
    this.plan(auth, work, offset, length, true, false);
    return await this.collect(auth, offset, length);
  }

  /** Counts one visited node. */
  node(work: WorkType): void {
    this.count(work, "nodes", 1, this.policy.nodes);
  }

  /** Continuation extents are globally unique within one object; recursion is bounded before reads. */
  async messages(auth: AuthorityType, work: WorkType, at: number): Promise<readonly MessageType[]> {
    const policy = this.policy;
    this.node(work);
    const prefix = await this.meta(auth, work, at, 16);
    const p = createView(prefix);
    if (prefix[0] !== 1) throw unsupported("HDF5 profile requires object-header version one.");
    zero(prefix.subarray(1, 2), "object header");
    zero(prefix.subarray(12, 16), "object header");
    const expected = p.getUint16(2, true), length = p.getUint32(8, true);
    if (length % 8) throw invalid("HDF5 object header size is not aligned.");
    const todo = [{ at: at + 16, length, depth: 0 }];
    const visited: [number, number][] = [[at, 16]];
    const result: MessageType[] = [];
    let total = 0;
    while (todo.length) {
      const next = todo.pop()!;
      assertAtMost(next.depth, policy.depth, "HDF5 continuation depth");
      assertExtent(this.end, next.at, next.length);
      let low = 0, high = visited.length;
      while (low < high) {
        const middle = (low + high) >>> 1;
        if (visited[middle]![0] < next.at) low = middle + 1;
        else high = middle;
      }
      const before = visited[low - 1], after = visited[low];
      if ((before && before[0] + before[1] > next.at) || (after && next.at + next.length > after[0])) {
        throw invalid("HDF5 object continuation extents overlap or cycle.");
      }
      visited.splice(low, 0, [next.at, next.length]);
      if (next.depth !== 0) this.node(work);
      const bytes = await this.meta(auth, work, next.at, next.length);
      let pos = 0;
      while (pos < bytes.length) {
        if (bytes.length - pos < 8) throw invalid("Truncated HDF5 object message.");
        const d = createView(bytes.subarray(pos));
        const type = d.getUint16(0, true), n = d.getUint16(2, true), flags = bytes[pos + 4]!;
        zero(bytes.subarray(pos + 5, pos + 8), "message");
        if (n % 8 || n > bytes.length - pos - 8) throw invalid("HDF5 message size is invalid.");
        if (flags & 0xfe) throw unsupported("HDF5 shared/conditional message flags are outside this profile.");
        this.count(work, "messages", 1, policy.messages);
        total++;
        const body = bytes.subarray(pos + 8, pos + 8 + n);
        pos += 8 + n;
        if (type === 16) {
          if (n !== 16) throw invalid("HDF5 continuation message size is invalid.");
          const c = createView(body);
          const offset = required(c, 0), size = toSafeInteger(c.getBigUint64(8, true), "HDF5 continuation size");
          if (size % 8 || size === 0) throw invalid("HDF5 continuation size is invalid.");
          todo.push({ at: offset, length: size, depth: next.depth + 1 });
        } else result.push({ type, bytes: body });
      }
    }
    if (total !== expected) throw invalid("HDF5 object message count disagrees with its header.");
    return result;
  }
}

/** Returns the one message of `type`. Two copies fail; a missing message fails unless `needed` is false. */
export function single(items: readonly MessageType[], type: number, needed = true): Uint8Array | undefined {
  const found = items.filter((x) => x.type === type);
  if (found.length > 1) throw invalid("Duplicate HDF5 authority message.");
  if (needed && !found.length) throw invalid("Missing HDF5 authority message.");
  return found[0]?.bytes;
}
