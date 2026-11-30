/** Public ArFS 0.15 metadata and selected file bytes over an explicit supplied inventory. @module */
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import type {
  ArfsDriveType,
  ArfsFile,
  ArfsFolderType,
  ArfsInputType,
  ArfsIssueType,
  ArfsOptionsType,
  ArfsTagType,
  ArfsView,
} from "./types.ts";
import { DriveSchema, EntitySchema, FileSchema, parseMetadata, txid, utf8, uuid } from "./check.ts";
import { FileEntry } from "./file.ts";
import { View } from "./view.ts";
import { authority, capture, collect } from "./work.ts";
import type { StableSourceType } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
/**
 * Builds a view of a public ArFS 0.15 drive (the Arweave file system) from metadata revisions you selected.
 *
 * ArFS stores each drive, folder and file as JSON metadata in Arweave transactions, and a newer transaction can
 * replace an older one. This reader does not fetch, query a gateway or pick the newest revision: you pass exactly one
 * metadata revision per entity, with its transaction ID, owner, tags and bytes. Opening checks each document within
 * the limits, refuses a repeated JSON key, and requires `size` and `lastModifiedDate` to be exact integers. It then
 * links folders and files to their parents. A missing root folder or parent is reported in `issues`, not guessed.
 *
 * The result says what it is: `integrity: "caller-supplied-metadata"` and `scope: "supplied-selected-revisions"`.
 * The reader does not authenticate the transactions you supply. `list` and `file` read only metadata; reading a
 * file's data needs the data transaction you bind with `file.read(data)`. Private (encrypted) drives are not
 * supported.
 *
 * @example
 * ```ts
 * import { openArfs } from "@okikio/opfs/content/arfs";
 *
 * const view = await openArfs({ drive: driveRevision, entities: [folderRevision, fileRevision] });
 * console.log(view.drive.name, view.issues.length);
 * for (const entity of view.entities) console.log(entity.kind, entity.name);
 * ```
 */
export async function openArfs(input: ArfsInputType, options: ArfsOptionsType = {}): Promise<ArfsView> {
  options = { ...options };
  const policy = {
    metadata: options.maxMetadataBytes ?? 1048576,
    total: options.maxTotalMetadataBytes ?? 16777216,
    entities: options.maxEntities ?? 10000,
    index: options.maxIndexBytes ?? 16777216,
    tags: options.maxTags ?? 64,
    tag: options.maxTagBytes ?? 4096,
    tagTotal: options.maxTagTotalBytes ?? 16384,
    name: options.maxNameBytes ?? 4096,
    depth: options.maxJsonDepth ?? 16,
    tokens: options.maxJsonTokens ?? 100000,
  };
  const hard = {
    metadata: 4194304,
    total: 67108864,
    entities: 65536,
    index: 67108864,
    tags: 256,
    tag: 65536,
    tagTotal: 65536,
    name: 65536,
    depth: 64,
    tokens: 1000000,
  };
  for (const [key, n] of Object.entries(policy)) {
    assertInteger(n, key);
    assertAtMost(n, hard[key as keyof typeof hard], `ArFS ${key} policy ceiling`);
  }
  options.signal?.throwIfAborted();
  const { drive: driveInput, entities: selected } = input;
  if (!Array.isArray(selected)) throw new TypeError("ArFS requires a finite selected inventory array.");
  const entityCount = selected.length;
  assertAtMost(entityCount, policy.entities, "ArFS selected entities");
  const records: {
    transactionId: string;
    owner: string;
    tags: readonly ArfsTagType[];
    source: StableSourceType;
    authority: Map<string, string>;
  }[] = [];
  let retained = 0, total = 0;
  const retain = (count: number): void => {
    assertAtMost(count, policy.index - retained, "ArFS retained index estimate");
    retained += count;
  };
  const txids = new Set<string>();
  // Authority fields are singular even when a repeated value is identical. Unknown tags can repeat inertly.
  const singular = new Set([
    "ArFS",
    "App-Name",
    "App-Version",
    "Content-Type",
    "Entity-Type",
    "Unix-Time",
    "Drive-Id",
    "Folder-Id",
    "File-Id",
    "Parent-Folder-Id",
    "Drive-Privacy",
    "Cipher",
    "Cipher-IV",
    "Drive-Auth-Mode",
    "Drive-Signature",
    "Signature-Type",
    "Pinned-Data-Tx",
  ]);
  for (let descriptorIndex = 0; descriptorIndex <= entityCount; descriptorIndex++) {
    const descriptor = descriptorIndex === 0 ? driveInput : selected[descriptorIndex - 1]!;
    const { transactionId, owner, tags, source } = descriptor;
    txid(transactionId);
    txid(owner);
    if (txids.has(transactionId)) throw invalid("Duplicate selected metadata transaction ID.");
    txids.add(transactionId);
    if (!Array.isArray(tags)) throw new TypeError("ArFS decoded tags must be an array.");
    const tagCount = tags.length;
    assertAtMost(tagCount, policy.tags, "ArFS tags");
    let tagBytes = 0;
    const values = new Map<string, string>();
    const copied: ArfsTagType[] = [];
    for (let tagIndex = 0; tagIndex < tagCount; tagIndex++) {
      const { name, value } = tags[tagIndex]!;
      tagBytes += utf8(name, policy.tag, "ArFS tag name") + utf8(value, policy.tag, "ArFS tag value");
      assertAtMost(tagBytes, policy.tagTotal, "ArFS aggregate tags");
      if (singular.has(name) && values.has(name)) throw invalid(`Duplicate ArFS authority tag ${name}.`);
      values.set(name, value);
      copied.push(Object.freeze({ name, value }));
    }
    const snapshot = capture(source);
    assertAtMost(snapshot.size, policy.metadata, "ArFS metadata bytes");
    total += snapshot.size;
    assertAtMost(total, policy.total, "ArFS aggregate metadata bytes");
    retain(
      512 + snapshot.size * 4 + tagBytes * 2 + tagCount * 64 +
        utf8(snapshot.identity, 65536, "ArFS source identity") * 2,
    );
    records.push({ transactionId, owner, tags: Object.freeze(copied), source: snapshot, authority: values });
  }
  const lifetime = authority(options);
  // Entire known metadata cost is admitted before the first source callback or raw text buffer allocation.
  const planned = {
    sourceBytes: total,
    requests: records.reduce((sum, r) => sum + Math.ceil(r.source.size / 65536), 0),
    decodedBytes: total,
    outputBytes: 0,
  };
  for (const [kind, count] of Object.entries(planned)) {
    for (const ledger of lifetime) ledger.reserve(kind as keyof FormatWorkType, count);
  }
  const work = { sourceBytes: 0, requests: 0, decodedBytes: 0, outputBytes: 0 };
  const output: (ArfsDriveType | ArfsFolderType | ArfsFile)[] = [];
  const logical = new Set<string>();
  for (const [index, record] of records.entries()) {
    const tag = (name: string): string => {
      const value = record.authority.get(name);
      if (value === undefined) throw invalid(`Missing ArFS ${name} tag.`);
      return value;
    };
    if (tag("ArFS") !== "0.15") throw unsupported("Only explicitly selected ArFS 0.15 metadata is supported.");
    if (
      tag("Content-Type") !== "application/json" || record.authority.has("Cipher") || record.authority.has("Cipher-IV")
    ) throw unsupported("Only unencrypted public ArFS JSON is supported.");
    const kind = tag("Entity-Type");
    if (!["drive", "folder", "file"].includes(kind)) {
      throw unsupported("ArFS snapshots, state and other entity types are not this profile.");
    }
    if ((index === 0) !== (kind === "drive")) {
      throw invalid("ArFS inventory must select one drive followed by folder/file revisions.");
    }
    if (kind === "drive" && tag("Drive-Privacy") !== "public") {
      throw unsupported("Private drives require a separate authenticated decryption profile.");
    }
    const driveId = uuid(tag("Drive-Id"));
    const id = kind === "drive" ? driveId : uuid(tag(kind === "file" ? "File-Id" : "Folder-Id"));
    if (logical.has(id)) throw invalid("Duplicate selected logical UUID (case-insensitive).");
    logical.add(id);
    const rawTime = tag("Unix-Time");
    if (!/^(?:0|[1-9][0-9]*)$/.test(rawTime) || !Number.isSafeInteger(Number(rawTime))) {
      throw invalid("ArFS Unix-Time must be nonnegative safe integer seconds.");
    }
    // Pre-reserved opening work is charged only once; collection still validates all native byte extents.
    const collected = await collect(record.source, 0, record.source.size, [], options.signal, true);
    for (const key of Object.keys(work) as (keyof FormatWorkType)[]) work[key] += collected.work[key];
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(collected.bytes);
    } catch {
      throw invalid("ArFS metadata requires strict UTF8.");
    }
    if (text.charCodeAt(0) === 0xfeff) throw invalid("ArFS JSON BOM is outside this profile.");
    const parsed = parseMetadata(text, policy.depth, policy.tokens, policy.metadata, kind === "file");
    const base = EntitySchema.safeParse(parsed);
    if (!base.success) throw invalid("Malformed ArFS name or isHidden field.");
    utf8(base.data.name, policy.name, "ArFS literal name");
    const parentRaw = record.authority.get("Parent-Folder-Id");
    const parentId = parentRaw === undefined ? undefined : uuid(parentRaw);
    const common = {
      id,
      driveId,
      transactionId: record.transactionId,
      owner: record.owner,
      name: base.data.name,
      isHidden: base.data.isHidden ?? false,
      unixTime: Number(rawTime),
      tags: record.tags,
      metadataJson: text,
      metadataSource: Object.freeze({
        size: record.source.size,
        identity: record.source.identity,
        stability: record.source.stability,
      }),
      ...(parentId === undefined ? {} : { parentId }),
    };
    if (kind === "drive") {
      if (parentId !== undefined) throw invalid("Drive metadata cannot select a parent folder.");
      const drive = DriveSchema.safeParse(parsed);
      if (!drive.success) throw invalid("ArFS drive requires rootFolderId.");
      output.push(Object.freeze({ ...common, kind: "drive", rootFolderId: uuid(drive.data.rootFolderId) }));
    } else if (kind === "folder") output.push(Object.freeze({ ...common, kind: "folder" }));
    else {
      if (parentId === undefined) throw invalid("ArFS file requires Parent-Folder-Id.");
      const file = FileSchema.safeParse(parsed);
      if (!file.success) throw invalid("Malformed public ArFS file authority fields.");
      txid(file.data.dataTxId);
      utf8(file.data.dataContentType, policy.tag, "ArFS data content type");
      if (file.data.pinnedDataOwner !== undefined) txid(file.data.pinnedDataOwner);
      const pin = record.authority.get("Pinned-Data-Tx");
      if (pin !== undefined && txid(pin) !== file.data.dataTxId) {
        throw invalid("Pinned-Data-Tx differs from file dataTxId.");
      }
      const { pinnedDataOwner, ...fields } = file.data;
      const entity: ArfsFile = Object.freeze(
        new FileEntry(
          { ...common, kind: "file", ...fields, ...(pinnedDataOwner === undefined ? {} : { pinnedDataOwner }) },
          { lifetime, signal: options.signal },
        ),
      );
      output.push(entity);
    }
  }
  const drive = output[0];
  if (drive?.kind !== "drive") throw invalid("Missing selected drive.");
  const entities = output.slice(1) as (ArfsFolderType | ArfsFile)[];
  const byId = new Map(entities.map((e) => [e.id, e]));
  const issues: ArfsIssueType[] = [];
  const root = byId.get(drive.rootFolderId);
  if (!root) issues.push(Object.freeze({ code: "missing-root-folder", id: drive.rootFolderId }));
  else if (root.kind !== "folder" || root.parentId !== undefined) {
    throw invalid("Selected root must be a parentless folder.");
  }
  // Linear coloring bounds parent traversal even when the supplied inventory contains a long chain.
  const done = new Set<string>();
  for (const entity of entities) {
    if (entity.driveId !== drive.id || entity.owner !== drive.owner) {
      throw invalid("Selected entity belongs to a different drive or metadata owner.");
    }
    if (entity.kind === "folder" && entity.id !== drive.rootFolderId && entity.parentId === undefined) {
      throw invalid("Nonroot folder requires a parent.");
    }
    if (entity.parentId && !byId.has(entity.parentId)) {
      issues.push(Object.freeze({ code: "missing-parent", id: entity.id }));
    }
    const path = new Set<string>();
    let current: ArfsFolderType | ArfsFile | undefined = entity;
    while (current && !done.has(current.id)) {
      if (path.has(current.id)) throw invalid("Cycle in supplied ArFS folder references.");
      path.add(current.id);
      const parent: ArfsFolderType | ArfsFile | undefined = current.parentId === undefined
        ? undefined
        : byId.get(current.parentId);
      if (parent && parent.kind !== "folder") throw invalid("ArFS parent identity selects a file.");
      current = parent;
    }
    for (const id of path) done.add(id);
  }
  return Object.freeze(
    new View({
      drive,
      entities: Object.freeze(entities),
      byId,
      issues: Object.freeze(issues),
      work: Object.freeze(work),
      signal: options.signal,
    }),
  );
}

export type {
  ArfsCallOptionsType,
  ArfsDataInputType,
  ArfsDriveType,
  ArfsEntityType,
  ArfsFile,
  ArfsFolderType,
  ArfsInputType,
  ArfsIssueType,
  ArfsMetadataInputType,
  ArfsOptionsType,
  ArfsReadOptionsType,
  ArfsReadType,
  ArfsTagType,
  ArfsView,
} from "./types.ts";
