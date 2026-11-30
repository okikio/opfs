/** OCFL 1.1 inventory inspection and selected-content fixity over caller-supplied files. @module */
import { assertAtMost, assertInteger, createChildLedger } from "../../format/budget.ts";
import { z } from "zod";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type {
  OcflArchive,
  OcflCoverageType,
  OcflEntryType,
  OcflFileType,
  OcflInputType,
  OcflOpenOptionsType,
} from "./types.ts";
import { Archive } from "./archive.ts";
import { hex, nonconflicting, parseInventory, pathOf, timestamp, utf8 } from "./check.ts";
import { OcflInventorySchema } from "./schema.ts";
import { bytesOf } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export { OcflInventorySchema, OcflUserSchema, OcflVersionSchema } from "./schema.ts";
export type { OcflInventoryType } from "./schema.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
/**
 * Reads one OCFL 1.1 object from the files you supply, starting with its `inventory.json`.
 *
 * You pass each file as a path relative to the object root and a {@link ByteSource}. The reader never lists a
 * directory, follows a link or fetches anything, so it works the same over a local folder, a ZIP or an object store.
 * Opening parses and checks the inventory: paths, digests, versions and the manifest must agree, and a repeated JSON
 * key is refused. `entries(version)` lists the logical files of one version, and `read` or `source` returns their
 * bytes.
 *
 * Reading does not check content. Call `verifyInventory` to check the inventory against its sidecar digest, and
 * `verifyContent` to check one file against the inventory, when you need that evidence. Nothing is written,
 * migrated or repaired.
 *
 * @example List version `v1` and read one file.
 * ```ts
 * import { openOcfl } from "@okikio/opfs/archive/ocfl";
 * import { createBlobSource } from "@okikio/opfs/source";
 *
 * const object = await openOcfl([
 *   { path: "inventory.json", source: createBlobSource(inventoryFile) },
 *   { path: "v1/content/report.pdf", source: createBlobSource(reportFile) },
 * ]);
 * console.log(object.entries("v1").map((entry) => entry.path));
 * const { bytes } = await object.read("v1", "report.pdf");
 * ```
 */
export async function openOcfl(
  input: readonly OcflInputType[],
  options: OcflOpenOptionsType = {},
): Promise<OcflArchive> {
  options = { ...options };
  const policy = {
    files: options.maxFiles ?? 10000,
    versions: options.maxVersions ?? 1000,
    refs: options.maxReferences ?? 100000,
    inventory: options.maxInventoryBytes ?? 1024 * 1024,
    path: options.maxPathBytes ?? 8192,
    metadata: options.maxMetadataBytes ?? 16 * 1024 * 1024,
    depth: options.maxJsonDepth ?? 16,
    tokens: options.maxJsonTokens ?? 500000,
    string: options.maxStringBytes ?? 65536,
    chunk: options.maxChunkBytes ?? 4096,
  };
  for (const [key, value] of Object.entries(policy)) assertInteger(value, key);
  if (policy.inventory > 16 * 1024 * 1024 || policy.depth > 64 || policy.chunk < 1 || policy.chunk > 65536) {
    throw new RangeError("OCFL inventory/depth/chunk implementation ceiling exceeded.");
  }
  if (!Array.isArray(input)) throw new TypeError("OCFL requires an explicit file inventory array.");
  assertAtMost(input.length, policy.files, "OCFL files");
  const sources = new Map<string, ByteSource>();
  const provenance = new Map<string, OcflFileType>();
  let retained = 0;
  let references = 0;
  function retain(count: number): void {
    assertAtMost(count, policy.metadata - retained, "OCFL metadata");
    retained += count;
  }
  function reference(path: string): void {
    assertAtMost(++references, policy.refs, "OCFL references");
    pathOf(path, policy.path);
    retain(128 + utf8(path, policy.path, "OCFL path bytes"));
  }
  for (const item of input) {
    pathOf(item.path, policy.path);
    if (sources.has(item.path)) throw invalid("Duplicate supplied OCFL file.");
    retain(128 + utf8(item.path, policy.path, "OCFL path bytes"));
    const { size, identity, stability } = item.source;
    assertInteger(size, "OCFL source size");
    if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
      throw new TypeError("Unknown OCFL source stability.");
    }
    if (!stability && !options.allowUnverifiedSource) {
      throw unsupported("OCFL requires stable sources or explicit unverified-source acceptance.");
    }
    sources.set(item.path, {
      size,
      read: item.source.read.bind(item.source),
      ...(identity === undefined ? {} : { identity }),
      ...(stability === undefined ? {} : { stability }),
    });
    provenance.set(
      item.path,
      Object.freeze({
        path: item.path,
        size,
        ...(identity === undefined ? {} : { identity }),
        stability: stability ?? "unverified",
      }),
    );
  }
  nonconflicting([...sources.keys()]);
  const ledger = createChildLedger(options);
  async function metadata(path: string, maximum: number): Promise<Uint8Array> {
    const source = sources.get(path);
    if (!source) throw invalid(`Missing OCFL metadata: ${path}.`);
    assertAtMost(source.size, maximum, "OCFL metadata file bytes");
    retain(source.size * 4);
    return (await bytesOf(source, 0, source.size, { ...options, ledger }, policy.chunk, true)).bytes;
  }
  const raw = await metadata("inventory.json", policy.inventory);
  if (raw[0] === 239 && raw[1] === 187 && raw[2] === 191) throw invalid("OCFL inventory UTF8 must not have a BOM.");
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    throw invalid("OCFL inventory is not UTF8.");
  }
  const candidate: unknown = parseInventory(text, policy.depth, policy.tokens, policy.string);
  const parsed = OcflInventorySchema.safeParse(candidate);
  if (!parsed.success) throw invalid("OCFL inventory shape or version is outside the strict 1.1 profile.");
  const inventory = parsed.data;
  // Preserve an inert algorithm named __proto__ without giving it object-prototype authority.
  // Its skipped block must be validated separately before restoration to the admitted metadata.
  const rawFixity = (candidate as { fixity?: Record<string, unknown> }).fixity;
  if (rawFixity && Object.hasOwn(rawFixity, "__proto__")) {
    const block = z.record(z.string(), z.array(z.string())).safeParse(rawFixity["__proto__"]);
    if (!block.success) throw invalid("Malformed OCFL fixity algorithm block.");
    Object.defineProperty(inventory.fixity!, "__proto__", { value: block.data, enumerable: true, configurable: true });
  }
  const digestLength = inventory.digestAlgorithm === "sha256" ? 64 : 128;
  const directory = inventory.contentDirectory ?? "content";
  pathOf(directory, policy.path);
  if (directory.includes("/")) throw invalid("OCFL contentDirectory must be one component.");
  const versions = Object.keys(inventory.versions);
  assertAtMost(versions.length, policy.versions, "OCFL versions");
  if (!versions.length) throw invalid("OCFL inventory needs at least one version.");
  // The specification's E011 rule forbids a padded sequence from exhausting its leading zero.
  // For example, v0001..v0100 is valid, while v001..v100 crosses the forbidden boundary.
  const padded = /^v0/.test(inventory.head);
  const width = inventory.head.length;
  const ordered = versions.map((name) => {
    if (
      !/^v[0-9]+$/.test(name) ||
      (padded ? name.length !== width || !name.startsWith("v0") : !/^v[1-9][0-9]*$/.test(name))
    ) throw invalid("Mixed or invalid OCFL version padding.");
    const index = BigInt(name.slice(1));
    if (index < 1n || index > BigInt(versions.length)) {
      throw invalid("OCFL version sequence has gaps or exceeds admitted versions.");
    }
    return { name, index: Number(index) };
  }).sort((a, b) => a.index - b.index);
  for (let i = 0; i < ordered.length; i++) {
    if (ordered[i]!.index !== i + 1) throw invalid("OCFL versions must be continuous.");
  }
  if (ordered.at(-1)!.name !== inventory.head) throw invalid("OCFL head must name the highest version.");
  const versionNames = new Set(versions);
  const manifest = new Map<string, readonly string[]>();
  const physical = new Set<string>();
  for (const [digest, paths] of Object.entries(inventory.manifest)) {
    const canonical = hex(digest, digestLength);
    if (manifest.has(canonical)) throw invalid("Case-colliding OCFL manifest digests.");
    if (!paths.length) throw invalid("Empty OCFL manifest copy array.");
    for (const path of paths) {
      reference(path);
      const parts = path.split("/");
      if (!versionNames.has(parts[0]!) || parts[1] !== directory || parts.length < 3) {
        throw invalid("OCFL content path is outside an admitted version content directory.");
      }
      if (physical.has(path)) throw invalid("OCFL physical content paths must be globally unique.");
      physical.add(path);
    }
    manifest.set(canonical, Object.freeze(paths));
  }
  nonconflicting([...physical]);
  const copyRecords = new Map(
    [...manifest].map(([digest, paths]) => [
      digest,
      Object.freeze(
        paths.map((path) => Object.freeze({ path, ...(provenance.has(path) ? { file: provenance.get(path)! } : {}) })),
      ),
    ]),
  );
  const usedDigests = new Set<string>();
  const states = new Map<string, Map<string, OcflEntryType>>();
  for (const { name } of ordered) {
    const version = inventory.versions[name]!;
    timestamp(version.created);
    const entries = new Map<string, OcflEntryType>();
    const stateDigests = new Set<string>();
    for (const [digest, paths] of Object.entries(version.state)) {
      const canonical = hex(digest, digestLength);
      if (stateDigests.has(canonical)) throw invalid("Case-colliding OCFL state digests.");
      stateDigests.add(canonical);
      const copies = manifest.get(canonical);
      if (!copies) throw invalid("OCFL state refers to an unknown manifest digest.");
      if (!paths.length) throw invalid("Empty OCFL state path array.");
      usedDigests.add(canonical);
      for (const path of paths) {
        reference(path);
        if (entries.has(path)) throw invalid("Duplicate OCFL logical path in version.");
        entries.set(
          path,
          Object.freeze({ version: name, path, digest: canonical, copies: copyRecords.get(canonical)! }),
        );
      }
    }
    nonconflicting([...entries.keys()]);
    states.set(name, entries);
  }
  for (const digest of manifest.keys()) {
    if (!usedDigests.has(digest)) throw invalid("OCFL manifest digest is not used in any version state.");
  }
  for (const [algorithm, block] of Object.entries(inventory.fixity ?? {})) {
    const seen = new Set<string>();
    const pathsSeen = new Set<string>();
    const length = new Map<string, number>([["md5", 32], ["sha1", 40], ["sha256", 64], ["sha512", 128], [
      "blake2b-512",
      128,
    ]]).get(algorithm);
    for (const [digest, paths] of Object.entries(block)) {
      const canonical = hex(digest, length);
      if (seen.has(canonical)) throw invalid("Case-colliding OCFL fixity digests.");
      seen.add(canonical);
      for (const path of paths) {
        reference(path);
        if (!physical.has(path) || pathsSeen.has(path)) {
          throw invalid("OCFL fixity must refer once to manifested content paths.");
        }
        pathsSeen.add(path);
      }
    }
  }
  // Freeze the serialized metadata recursively so callers cannot change later selection or integrity authority.
  function freeze(value: unknown): void {
    if (value && typeof value === "object") {
      for (const child of Object.values(value)) freeze(child);
      Object.freeze(value);
    }
  }
  freeze(inventory);
  const issues: { code: OcflCoverageType["issues"][number]["code"]; path: string }[] = [];
  function issue(code: OcflCoverageType["issues"][number]["code"], path: string): void {
    reference(path);
    issues.push(Object.freeze({ code, path }));
  }
  for (const path of physical) if (!sources.has(path)) issue("missing-content", path);
  for (const path of sources.keys()) {
    const parts = path.split("/");
    if (versionNames.has(parts[0]!) && parts[1] === directory && !physical.has(path)) issue("unlisted-content", path);
  }
  const declaration = "0=ocfl_object_1.1";
  if (!sources.has(declaration)) issue("declaration-missing", declaration);
  else {
    const actual = await metadata(declaration, 64);
    const wanted = new TextEncoder().encode("ocfl_object_1.1\n");
    if (actual.length !== wanted.length || !actual.every((byte, index) => byte === wanted[index])) {
      issue("declaration-mismatch", declaration);
    }
  }
  const sidecar = "inventory.json." + inventory.digestAlgorithm;
  let expected: string | undefined;
  if (!sources.has(sidecar)) issue("sidecar-missing", sidecar);
  else {
    const bytes = await metadata(sidecar, 1024);
    let sideText: string;
    try {
      sideText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw invalid("OCFL sidecar must be UTF8.");
    }
    const match = /^([0-9a-fA-F]+)[ \t]+inventory\.json(?:\r?\n)?$/.exec(sideText);
    if (!match || match[1]!.length !== digestLength) issue("sidecar-mismatch", sidecar);
    else expected = match[1]!.toLowerCase();
  }
  const headPath = inventory.head + "/inventory.json";
  let headInventory: OcflCoverageType["headInventory"] = "missing";
  if (!sources.has(headPath)) issue("head-inventory-missing", headPath);
  else {
    const head = await metadata(headPath, policy.inventory);
    headInventory = head.length === raw.length && head.every((b, i) => b === raw[i]) ? "equal" : "different";
    if (headInventory === "different") issue("head-inventory-mismatch", headPath);
  }
  const coverage: OcflCoverageType = Object.freeze({
    scope: "supplied-object-files",
    issues: Object.freeze(issues),
    headInventory,
    historicalInventories: "unexamined",
  });
  const files = Object.freeze([...provenance.values()]);
  return Object.freeze(
    new Archive({
      inventory,
      files,
      coverage,
      states,
      sources,
      provenance,
      ledger,
      options,
      chunk: policy.chunk,
      raw,
      expected,
    }),
  );
}

export type {
  OcflArchive,
  OcflCoverageType,
  OcflEntryType,
  OcflFileType,
  OcflInputType,
  OcflOpenOptionsType,
  OcflSelectOptionsType,
  OcflVerificationType,
  OcflVerifyOptionsType,
} from "./types.ts";
