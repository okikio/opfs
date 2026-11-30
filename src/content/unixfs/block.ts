/** DAG-PB and UnixFS block decoding, and HAMT shard and name-hash checks. @module */
import { assertAtMost, toSafeInteger } from "../../format/budget.ts";
import { parseCid } from "../cid.ts";
import { murmur } from "./murmur.ts";
import type { UnixfsLinkType, UnixfsMetadataType } from "./types.ts";
import { invalid, unsupported } from "./work.ts";
import type { LinkType, NodeType, Work } from "./work.ts";

/** Admit UTF8 hash input before allocating it. Hash steps conservatively cover bounded BigInt arithmetic. */
export function nameHash(name: string, work: Work): Uint8Array {
  let length = 0;
  for (const point of name) {
    const code = point.codePointAt(0)!;
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  work.step(length + 96 * Math.max(1, Math.ceil(length / 16)));
  work.charge("decodedBytes", length + 8);
  work.used.nameHashes++;
  work.used.hashBytes += length;
  const result = murmur(new TextEncoder().encode(name));
  work.signal?.throwIfAborted();
  return result;
}
/** Validate all leaves in each touched shard against its entire routing prefix.
 * Other shards remain unexamined. Internal shard edges consume one of exactly eight hash bytes.
 */
export function shard(current: NodeType, path: readonly number[], work: Work): void {
  if (current.kind !== "hamt-directory") throw invalid("HAMT shard link targets a different node type");
  if (path.length >= 8) throw invalid("HAMT route exceeds its 64-bit hash");
  work.used.hamtShards++;
  for (const entry of current.links) {
    const bucket = Number.parseInt(entry.name.slice(0, 2), 16);
    work.step(path.length + 1);
    if (entry.name.length === 2) {
      if (path.length === 7) throw invalid("HAMT internal link exhausts its 64-bit hash");
      continue;
    }
    work.charge("decodedBytes", entry.name.length * 2);
    const hash = nameHash(entry.name.slice(2), work);
    if (hash[path.length] !== bucket || path.some((value, index) => value !== hash[index])) {
      throw invalid("HAMT leaf name disagrees with its complete hash route");
    }
  }
}

/** Minimal protobuf2 wire reader. uint64 remains BigInt until its actual semantic range is checked. */
class Proto {
  readonly bytes: Uint8Array;
  readonly work: Work;
  at = 0;
  constructor(bytes: Uint8Array, work: Work) {
    this.bytes = bytes;
    this.work = work;
  }
  uint(): bigint {
    let value = 0n;
    for (let i = 0; i < 10; i++) {
      this.work.step();
      const byte = this.bytes[this.at++];
      if (byte === undefined || (i === 9 && byte > 1)) throw invalid("truncated or overflowing uint64");
      value |= BigInt(byte & 127) << BigInt(i * 7);
      if (byte < 128) {
        if (i && byte === 0) throw invalid("non-minimal protobuf varint");
        return value;
      }
    }
    throw invalid("oversized protobuf varint");
  }
  field(): { field: number; wire: number } {
    const key = this.uint();
    if (key > 0xffffffffn || key < 8n) throw invalid("invalid protobuf field tag");
    return { field: Number(key >> 3n), wire: Number(key & 7n) };
  }
  data(): Uint8Array {
    const size = toSafeInteger(this.uint(), "UnixFS logical size");
    if (size > this.bytes.length - this.at) throw invalid("protobuf byte extent exceeds its enclosing message");
    this.work.step(size);
    const result = this.bytes.subarray(this.at, this.at + size);
    this.at += size;
    return result;
  }
  fixed(): number {
    this.work.step(4);
    if (this.at + 4 > this.bytes.length) throw invalid("truncated fixed32");
    const value = new DataView(this.bytes.buffer, this.bytes.byteOffset + this.at, 4).getUint32(0, true);
    this.at += 4;
    return value;
  }
}
/** Decodes bytes as UTF-8 within a length limit, and fails on invalid sequences. */
function utf8(bytes: Uint8Array, maximum: number): string {
  assertAtMost(bytes.length, maximum, `UnixFS ${"name bytes"}`);
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}
/** Decodes the `mtime` field of the metadata. */
function time(bytes: Uint8Array, work: Work): UnixfsMetadataType["mtime"] {
  const reader = new Proto(bytes, work);
  let seconds: string | undefined, nanoseconds: number | undefined;
  while (reader.at < bytes.length) {
    const { field, wire } = reader.field();
    if (field === 1 && wire === 0 && seconds === undefined) seconds = BigInt.asIntN(64, reader.uint()).toString();
    else if (field === 2 && wire === 5 && nanoseconds === undefined) {
      nanoseconds = reader.fixed();
      if (!nanoseconds || nanoseconds > 999999999) throw invalid("mtime fractional value outside 1..999999999");
    } else throw invalid("duplicate or unknown mtime field");
  }
  if (seconds === undefined) throw invalid("mtime requires Seconds");
  return Object.freeze({ seconds, ...(nanoseconds === undefined ? {} : { nanoseconds }) });
}
/** PBLink fields are ordered and unique; Hash syntax is checked even for an unopened child. */
function link(bytes: Uint8Array, work: Work): UnixfsLinkType {
  work.index(256); // Reserve link objects, array slots and duplicate-name bookkeeping before creating them.
  const reader = new Proto(bytes, work);
  let previous = 0, cid: string | undefined, name = "", tsize: string | undefined;
  while (reader.at < bytes.length) {
    const { field, wire } = reader.field();
    if (field <= previous || field > 3) throw invalid("PBLink fields must be ordered, known and unique");
    previous = field;
    if (field === 1 && wire === 2) {
      const hash = reader.data();
      if (hash.length > 256) throw invalid("PBLink CID exceeds admission limit");
      work.index(hash.length * 4); // Canonical base32 text plus owned CID parsing fields.
      cid = parseCid(hash).id;
    } else if (field === 2 && wire === 2) {
      const bytes = reader.data();
      assertAtMost(bytes.length, work.policy.name, `UnixFS ${"name bytes"}`);
      work.index(bytes.length * 2);
      name = utf8(bytes, work.policy.name);
    } else if (field === 3 && wire === 0) tsize = reader.uint().toString();
    else throw invalid("PBLink wire type does not match its field");
  }
  if (cid === undefined) throw invalid("PBLink requires a valid Hash");
  return Object.freeze({ cid, name, ...(tsize === undefined ? {} : { tsize }) });
}
/** Strict UnixFS data, with both expanded and packed repeated blocksizes accepted in wire order. */
export function node(cid: string, bytes: Uint8Array, codec: number, work: Work, hamt: boolean): NodeType {
  if (codec === 0x55) {
    return { cid, kind: "file", bytes, data: bytes, links: [], size: bytes.length, metadata: Object.freeze({}) };
  }
  const reader = new Proto(bytes, work), links: UnixfsLinkType[] = [];
  let data: Uint8Array | undefined, group: "links" | "data" | undefined, dataFirst = false;
  while (reader.at < bytes.length) {
    const { field, wire } = reader.field();
    if (field === 1 && wire === 2 && data === undefined) {
      dataFirst = group === undefined;
      group = "data";
      data = reader.data();
    } else if (field === 2 && wire === 2) {
      if (group === "data" && !dataFirst) throw invalid("PBNode Links cannot straddle Data");
      group = "links";
      assertAtMost(1, work.policy.links - links.length, `UnixFS ${"links per node"}`);
      work.used.links++;
      links.push(link(reader.data(), work));
    } else throw invalid("PBNode field is duplicate, unknown or has the wrong wire type");
  }
  if (data === undefined) throw unsupported("missing UnixFS Data; legacy empty directories are not inferred");
  const inner = new Proto(data, work), seen = new Set<number>(), sizes: number[] = [];
  let type: number | undefined, body: Uint8Array = new Uint8Array(0), declared: number | undefined;
  let mode: number | undefined,
    mtime: UnixfsMetadataType["mtime"],
    hashType: number | undefined,
    fanout: number | undefined;
  while (inner.at < data.length) {
    const { field, wire } = inner.field();
    if (field !== 4) {
      if (seen.has(field)) throw invalid("duplicate singular UnixFS field");
      seen.add(field);
    }
    if (field === 1 && wire === 0) type = toSafeInteger(inner.uint(), "UnixFS logical size");
    else if (field === 2 && wire === 2) body = inner.data();
    else if (field === 3 && wire === 0) declared = toSafeInteger(inner.uint(), "UnixFS logical size");
    else if (field === 4 && (wire === 0 || wire === 2)) {
      const add = (value: bigint): void => {
        assertAtMost(1, work.policy.links - sizes.length, `UnixFS ${"blocksizes"}`);
        work.index(8);
        sizes.push(toSafeInteger(value, "UnixFS logical size"));
      };
      if (wire === 0) add(inner.uint());
      else {
        const packed = new Proto(inner.data(), work);
        while (packed.at < packed.bytes.length) add(packed.uint());
      }
    } else if (field === 5 && wire === 0) hashType = toSafeInteger(inner.uint(), "UnixFS logical size");
    else if (field === 6 && wire === 0) fanout = toSafeInteger(inner.uint(), "UnixFS logical size");
    else if (field === 7 && wire === 0) {
      const raw = inner.uint();
      if (raw > 0xffffffffn) throw invalid("mode exceeds uint32");
      mode = Number(raw);
    } else if (field === 8 && wire === 2) mtime = time(inner.data(), work);
    else throw invalid("unknown UnixFS field or wire type");
  }
  const metadata = Object.freeze({
    ...(mode === undefined ? {} : { modeRaw: mode, mode: mode & 0xfff }),
    ...(mtime === undefined ? {} : { mtime }),
  });
  if (type !== 5 && (hashType !== undefined || fanout !== undefined)) {
    throw unsupported("HAMT fields on a non-HAMT node");
  }
  if (type === 2) {
    if (sizes.length !== links.length) throw invalid("File Links and blocksizes counts disagree");
    let size = body.length;
    const files: LinkType[] = [];
    for (let i = 0; i < links.length; i++) {
      if (links[i]!.name !== "") throw invalid("File child links cannot have nonempty names");
      if (sizes[i]! > Number.MAX_SAFE_INTEGER - size) throw unsupported("file size sum exceeds exact integers");
      files.push(Object.freeze({ ...links[i]!, size: sizes[i]!, offset: size }));
      size += sizes[i]!;
    }
    if (size !== (declared ?? 0)) throw invalid("File filesize does not match inline bytes plus blocksizes");
    return {
      cid,
      kind: "file",
      bytes,
      data: body,
      links: files,
      size,
      metadata,
    };
  }
  if (type !== 1 && type !== 4 && type !== 5) throw unsupported(`node type ${type === undefined ? "missing" : type}`);
  if (declared !== undefined || sizes.length) throw unsupported("file-size fields on a non-file node");
  if (type === 5) {
    if (!hamt) throw unsupported("HAMT requires explicit hamtProfile: kubo-fanout-256");
    if (hashType !== 0x22 || fanout !== 256) throw unsupported("HAMT requires Murmur3 x64-64 and fanout 256");
    if (body.length > 32) throw invalid("HAMT bitmap exceeds 256 buckets");
    let occupied = 0, previous = -1;
    work.step(body.length * 8);
    for (const byte of body) for (let bit = 0; bit < 8; bit++) occupied += (byte >> bit) & 1;
    if (occupied !== links.length) throw invalid("HAMT bitmap and link counts disagree");
    for (const entry of links) {
      work.step(entry.name.length + 1);
      if (!/^[0-9A-F]{2}/.test(entry.name)) throw invalid("HAMT link requires two uppercase bucket characters");
      const bucket = Number.parseInt(entry.name.slice(0, 2), 16), at = body.length - 1 - (bucket >> 3);
      if (bucket <= previous || at < 0 || !(body[at]! & (1 << (bucket & 7)))) {
        throw invalid("HAMT bucket order, uniqueness or occupancy disagrees");
      }
      previous = bucket;
    }
    return { cid, kind: "hamt-directory", bytes, data: body, links, size: 0, metadata };
  }
  if (type === 4) {
    if (links.length) throw invalid("Symlink cannot have child links");
    work.charge("decodedBytes", body.length); // The public metadata target is one additional owned copy.
    return { cid, kind: "symlink", bytes, data: body, links, size: 0, metadata };
  }
  const names = new Set<string>();
  for (const item of links) {
    if (names.has(item.name)) throw invalid("duplicate directory name");
    names.add(item.name);
  }
  return { cid, kind: "directory", bytes, data: body, links, size: 0, metadata };
}
