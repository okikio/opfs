/** Verified UnixFS file ranges and literal directory links, without a transport or mutable filesystem. @module */
import { assertInteger, createFormatLedger } from "../../format/budget.ts";
import { parseCid } from "../cid.ts";
import type { UnixfsBlockReaderType, UnixfsNodeType, UnixfsOptionsType } from "./types.ts";
import { shard } from "./block.ts";
import { view } from "./node.ts";
import { Reader } from "./reader.ts";
import { Work } from "./work.ts";
import type { PolicyType } from "./work.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type {
  UnixfsBaseType,
  UnixfsBlockReaderType,
  UnixfsCallOptionsType,
  UnixfsDirectory,
  UnixfsFile,
  UnixfsHamt,
  UnixfsLinkType,
  UnixfsListingType,
  UnixfsMetadataType,
  UnixfsNodeType,
  UnixfsOptionsType,
  UnixfsReadOptionsType,
  UnixfsReadType,
  UnixfsSymlinkType,
  UnixfsVerificationType,
  UnixfsWorkType,
} from "./types.ts";

/**
 * Opens one IPFS UnixFS node by its CID and checks every block it loads against that CID.
 *
 * You supply `readBlock`, a function that returns the bytes of one block by CID, from a CAR file, a gateway or a
 * local store. The reader never discovers a gateway, a filesystem or credentials, and it hashes each block with the
 * `subtle` you pass, so a block that does not match its SHA-256 CID is refused. Raw and DAG-PB blocks are supported.
 *
 * The result is a file, a directory, a HAMT-sharded directory (with `hamtProfile: "kubo-fanout-256"`) or a symlink.
 * A file `read` loads only the branches that cover the requested range. `verify()` walks every block of the file,
 * including zero-size links, when you need evidence for the whole file. A directory `open(name)` looks up one literal
 * name; it is not a path or URI resolver. No operation checks sibling directories or a whole CAR. `readBlock` stays
 * borrowed.
 *
 * @example Read a file inside a directory from a CAR you already indexed.
 * ```ts
 * import { openUnixfs } from "@okikio/opfs/content/unixfs";
 *
 * const readBlock = (cid: string, { maxBytes }: { maxBytes: number }) => blocks.read(cid, maxBytes);
 * const root = await openUnixfs(rootCid, readBlock, { subtle: crypto.subtle });
 * if (root.kind === "directory") {
 *   const file = await root.open("readme.txt");
 *   if (file.kind === "file") console.log(new TextDecoder().decode((await file.read()).bytes));
 * }
 * ```
 */
export async function openUnixfs(
  root: string | Uint8Array,
  readBlock: UnixfsBlockReaderType,
  options: UnixfsOptionsType,
): Promise<UnixfsNodeType> {
  options = { ...options };
  if (typeof readBlock !== "function") throw new TypeError("UnixFS requires an explicit block reader.");
  const digest = options.subtle.digest.bind(options.subtle), openingSignal = options.signal;
  if (options.hamtProfile !== undefined && options.hamtProfile !== "kubo-fanout-256") {
    throw new TypeError("UnixFS requires a named supported HAMT profile.");
  }
  const hamt = options.hamtProfile === "kubo-fanout-256";
  const policy: PolicyType = {
    block: options.maxBlockBytes ?? 1048576,
    links: options.maxLinks ?? 16384,
    depth: options.maxDepth ?? 64,
    name: options.maxNameBytes ?? 4096,
    index: options.maxIndexBytes ?? 4194304,
    nodes: options.maxNodes ?? 4096,
    edges: options.maxEdges ?? 100000,
    steps: options.maxSteps ?? 16777216,
    cache: options.maxCacheBytes ?? 4194304,
    entries: options.maxDirectoryEntries ?? 16384,
  };
  const ceilings: PolicyType = {
    block: 8388608,
    links: 65536,
    depth: 128,
    name: 65536,
    index: 16777216,
    nodes: 65536,
    edges: 1000000,
    steps: 67108864,
    cache: 16777216,
    entries: 65536,
  };
  for (const [key, value] of Object.entries(policy)) {
    assertInteger(value, `UnixFS ${key}`);
    if (value > ceilings[key as keyof PolicyType]) throw new RangeError("UnixFS implementation ceiling exceeded.");
  }
  const lifetime = createFormatLedger(options);
  const parents = [lifetime, ...(options.ledger ? [options.ledger] : [])];
  const reader = new Reader(readBlock, digest, policy, hamt, openingSignal);
  const work = new Work(parents, policy, openingSignal);
  const selected = await reader.load(parseCid(root).id, work, 0);
  if (selected.kind === "hamt-directory") shard(selected, [], work);
  return view(
    { reader, current: selected, depth: 0, ancestors: parents, signal: openingSignal },
    work.inspect(),
  );
}
