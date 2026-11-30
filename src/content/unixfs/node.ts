/** The values that `openUnixfs` and `open()` return: files, directories, HAMT directories and symlinks. @module */
import { assertAtMost, createFormatLedger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type {
  UnixfsCallOptionsType,
  UnixfsDirectory,
  UnixfsFile,
  UnixfsHamt,
  UnixfsLinkType,
  UnixfsListingType,
  UnixfsMetadataType,
  UnixfsNodeType,
  UnixfsReadOptionsType,
  UnixfsReadType,
  UnixfsVerificationType,
  UnixfsWorkType,
} from "./types.ts";
import { shard } from "./block.ts";
import type { Reader } from "./reader.ts";
import { invalid, signals } from "./work.ts";
import type { LinkType, NodeType } from "./work.ts";

/** What every node keeps: the shared reader, its decoded block, its depth and the ledgers and signal it inherits. */
interface PlaceType {
  readonly reader: Reader;
  readonly current: NodeType;
  readonly depth: number;
  /** Ledgers of the open call and of each `open()` on the way to this node. Later calls charge all of them. */
  readonly ancestors: readonly FormatLedger[];
  readonly signal: AbortSignal | undefined;
}

/** Matches a string with an unpaired surrogate. */
const unpaired = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u;

/** Returns the frozen public value of a decoded node, with the work of the call that produced it. */
export function view(place: PlaceType, opened: UnixfsWorkType): UnixfsNodeType {
  const { current } = place;
  if (current.kind === "symlink") {
    return Object.freeze({
      cid: current.cid,
      integrity: "sha2-256-block",
      metadata: current.metadata,
      work: Object.freeze(opened),
      kind: "symlink",
      target: new Uint8Array(current.data),
    });
  }
  const value = current.kind === "hamt-directory"
    ? new Hamt(place, opened)
    : current.kind === "directory"
    ? new Directory(place, opened)
    : new FileNode(place, opened);
  return Object.freeze(value);
}

/** The ledgers of a child call: every ancestor ledger, then the call's own limits and ledger. */
function parents(place: PlaceType, call: UnixfsCallOptionsType): FormatLedger[] {
  return [...place.ancestors, createFormatLedger(call), ...(call.ledger ? [call.ledger] : [])];
}

/** A UnixFS file. Reads load only the branches that cover the range. */
export class FileNode implements UnixfsFile {
  readonly kind = "file" as const;
  readonly size: number;
  readonly cid: string;
  readonly integrity = "sha2-256-block" as const;
  readonly metadata: UnixfsMetadataType;
  readonly work: UnixfsWorkType;
  readonly #place: PlaceType;

  constructor(place: PlaceType, opened: UnixfsWorkType) {
    this.#place = place;
    this.cid = place.current.cid;
    this.metadata = place.current.metadata;
    this.work = Object.freeze(opened);
    this.size = place.current.size;
  }

  read(call: UnixfsReadOptionsType = {}): Promise<UnixfsReadType> {
    const { reader, current, depth, ancestors, signal } = this.#place;
    return reader.read(current, depth, ancestors, signal, call);
  }

  async verify(call: UnixfsCallOptionsType = {}): Promise<UnixfsVerificationType> {
    const { reader, current, depth, ancestors, signal } = this.#place;
    call = { ...call };
    const work = reader.context(ancestors, call, signal);
    await reader.walk(current, 0, 0, true, work, depth, undefined);
    return { integrity: "sha2-256-blocks", scope: "complete-file", work: work.inspect() };
  }

  source(call: UnixfsCallOptionsType = {}): ByteSource {
    const { reader, current, depth, signal } = this.#place;
    call = { ...call };
    const sourceSignal = signals(signal, call.signal), sourceParents = parents(this.#place, call);
    return Object.freeze({
      size: current.size,
      stability: "immutable",
      identity: JSON.stringify([current.cid, "unixfs-file-sha2-256"]),
      async read(offset: number, length: number, next: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
        const result = await reader.read(current, depth, sourceParents, signals(sourceSignal, next.signal), {
          offset,
          length,
        });
        return result.bytes;
      },
    });
  }
}

/** A plain UnixFS directory. `open(name)` looks up one literal name in the local link list. */
export class Directory implements UnixfsDirectory {
  readonly kind = "directory" as const;
  readonly entries: readonly UnixfsLinkType[];
  readonly cid: string;
  readonly integrity = "sha2-256-block" as const;
  readonly metadata: UnixfsMetadataType;
  readonly work: UnixfsWorkType;
  readonly #place: PlaceType;

  constructor(place: PlaceType, opened: UnixfsWorkType) {
    this.#place = place;
    this.cid = place.current.cid;
    this.metadata = place.current.metadata;
    this.work = Object.freeze(opened);
    this.entries = Object.freeze(
      place.current.links.map(({ cid, name, tsize }) =>
        Object.freeze({ cid, name, ...(tsize === undefined ? {} : { tsize }) })
      ),
    );
  }

  async open(name: string, call: UnixfsCallOptionsType = {}): Promise<UnixfsNodeType> {
    const { reader, current, depth, signal } = this.#place, policy = reader.policy;
    call = { ...call };
    if (typeof name !== "string" || name.length > policy.name || unpaired.test(name)) {
      throw new TypeError("UnixFS lookup requires a bounded well-formed literal name.");
    }
    assertAtMost(new TextEncoder().encode(name).length, policy.name, `UnixFS ${"lookup name bytes"}`);
    const childParents = parents(this.#place, call);
    const childSignal = signals(signal, call.signal), work = reader.context(childParents, {}, childSignal);
    let entry: LinkType | undefined;
    for (const item of current.links) {
      work.edge();
      work.step(item.name.length + name.length);
      if (item.name === name) {
        entry = item;
        break;
      }
    }
    if (!entry) throw invalid("literal directory name is absent");
    const child = await reader.load(entry.cid, work, depth + 1);
    if (child.kind === "hamt-directory") shard(child, [], work);
    return view(
      { reader, current: child, depth: depth + 1, ancestors: childParents, signal: childSignal },
      work.inspect(),
    );
  }
}

/** A HAMT-sharded directory in the `kubo-fanout-256` profile. `open(name)` follows one hash route. */
export class Hamt implements UnixfsHamt {
  readonly kind = "hamt-directory" as const;
  readonly profile = "kubo-fanout-256" as const;
  readonly cid: string;
  readonly integrity = "sha2-256-block" as const;
  readonly metadata: UnixfsMetadataType;
  readonly work: UnixfsWorkType;
  readonly #place: PlaceType;

  constructor(place: PlaceType, opened: UnixfsWorkType) {
    this.#place = place;
    this.cid = place.current.cid;
    this.metadata = place.current.metadata;
    this.work = Object.freeze(opened);
  }

  async open(name: string, call: UnixfsCallOptionsType = {}): Promise<UnixfsNodeType> {
    const { reader, current, depth, signal } = this.#place, policy = reader.policy;
    call = { ...call };
    if (typeof name !== "string" || !name.length || name.length > policy.name - 2 || unpaired.test(name)) {
      throw new TypeError("UnixFS HAMT lookup requires a nonempty bounded well-formed literal name.");
    }
    // A non-ASCII caller name can fit UTF16 admission yet exceed its serialized UTF8 ceiling.
    let nameBytes = 0;
    for (const point of name) {
      const code = point.codePointAt(0)!;
      nameBytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    }
    assertAtMost(nameBytes + 2, policy.name, `UnixFS ${"HAMT lookup name bytes including prefix"}`);
    const childParents = parents(this.#place, call);
    const childSignal = signals(signal, call.signal), work = reader.context(childParents, {}, childSignal);
    const child = await reader.lookup(current, name, depth, work);
    return view(
      { reader, current: child.node, depth: child.depth, ancestors: childParents, signal: childSignal },
      work.inspect(),
    );
  }

  list(call: UnixfsCallOptionsType = {}): Promise<UnixfsListingType> {
    const { reader, current, depth, ancestors, signal } = this.#place;
    call = { ...call };
    return reader.listing(current, depth, reader.context(ancestors, call, signal));
  }
}
