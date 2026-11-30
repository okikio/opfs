/** Bounded BagIt 1.0 metadata and selected-file fixity over an explicit inventory. @module */
import { assertAtMost, assertInteger, createChildLedger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type {
  BagitArchive,
  BagitCoverageType,
  BagitFetchType,
  BagitFieldType,
  BagitFileType,
  BagitInputType,
  BagitManifestType,
  BagitOpenOptionsType,
  BagitRowType,
} from "./types.ts";
import { Archive } from "./archive.ts";
import { admitPath, bytesOf, decodePath } from "./work.ts";
export { FormatError } from "../../format/error.ts";
export { createFormatLedger } from "../../format/budget.ts";
export type { FormatErrorCodeType } from "../../format/error.ts";
export type { FormatLedger, FormatLimitsType, FormatWorkType } from "../../format/budget.ts";

/** Parse a bounded UTF8 BagIt 1.0 metadata profile without discovering or fetching any resources. */
export async function openBagit(
  input: readonly BagitInputType[],
  options: BagitOpenOptionsType = {},
): Promise<BagitArchive> {
  options = { ...options };
  const policy = {
    files: options.maxFiles ?? 10000,
    manifests: options.maxManifests ?? 64,
    rows: options.maxRows ?? 100000,
    tag: options.maxTagBytes ?? 1024 * 1024,
    total: options.maxTotalTagBytes ?? 8 * 1024 * 1024,
    path: options.maxPathBytes ?? 8192,
    line: options.maxLineBytes ?? 16384,
    metadata: options.maxMetadataBytes ?? 16 * 1024 * 1024,
    chunk: options.maxChunkBytes ?? 4096,
  };
  for (const [name, value] of Object.entries(policy)) assertInteger(value, name);
  if (policy.chunk < 1 || policy.chunk > 65536) throw new RangeError("maxChunkBytes must be 1..65536.");
  if (!Array.isArray(input)) throw new TypeError("BagIt requires an explicit inventory array.");
  assertAtMost(input.length, policy.files, "BagIt inventory records");
  const sources = new Map<string, ByteSource>();
  const paths = new Map<string, "file" | "directory">();
  const files: BagitFileType[] = [];
  let retained = 0;
  function retain(bytes: number): void {
    assertAtMost(bytes, policy.metadata - retained, "BagIt metadata");
    retained += bytes;
  }
  for (const entry of input) {
    admitPath(entry.path, policy.path);
    if (paths.has(entry.path)) throw invalid("Duplicate BagIt inventory path.");
    if (entry.kind !== "file" && entry.kind !== "directory") {
      throw new TypeError("BagIt inventory entries must be files or directories.");
    }
    paths.set(entry.path, entry.kind);
    retain(new TextEncoder().encode(entry.path).length + 128);
    if (entry.kind === "file") {
      const { size, identity, stability } = entry.source;
      assertInteger(size, "BagIt file size");
      if (stability !== undefined && !["immutable", "provider", "caller"].includes(stability)) {
        throw new TypeError("Unknown source stability evidence.");
      }
      if (!stability && !options.allowUnverifiedSource) {
        throw unsupported("BagIt needs stable file sources or explicit unverified-source acceptance.");
      }
      const captured: ByteSource = {
        size,
        read: entry.source.read.bind(entry.source),
        ...(identity === undefined ? {} : { identity }),
        ...(stability === undefined ? {} : { stability }),
      };
      sources.set(entry.path, captured);
      files.push(
        Object.freeze({
          path: entry.path,
          size,
          ...(identity === undefined ? {} : { identity }),
          stability: stability ?? "unverified",
        }),
      );
    }
  }
  for (const name of paths.keys()) {
    const components = name.split("/");
    for (let index = 1; index < components.length; index++) {
      if (paths.get(components.slice(0, index).join("/")) === "file") {
        throw invalid("BagIt inventory contains a file/directory ancestor collision.");
      }
    }
  }
  options.signal?.throwIfAborted();
  const ledger = createChildLedger(options);
  let totalTag = 0;
  let rows = 0;
  function row(): void {
    assertAtMost(++rows, policy.rows, "BagIt rows");
    retain(128);
  }
  async function lines(path: string): Promise<string[]> {
    const source = sources.get(path);
    if (!source) throw invalid(`Required BagIt tag file is absent: ${path}`);
    assertAtMost(source.size, policy.tag, "BagIt tag bytes");
    assertAtMost(source.size, policy.total - totalTag, "BagIt total tag bytes");
    totalTag += source.size;
    retain(source.size);
    const result = await bytesOf(source, 0, source.size, { ...options, ledger }, policy.chunk, true);
    const bytes = result.bytes;
    if (bytes[0] === 239 && bytes[1] === 187 && bytes[2] === 191) {
      throw invalid("UTF8 BagIt tag files must not have a BOM.");
    }
    // Admit physical lines before split() can allocate one string slot per newline.
    let physicalLines = 0;
    let lineStart = 0;
    for (let index = 0; index < bytes.length; index++) {
      if (bytes[index] === 13 || bytes[index] === 10) {
        assertAtMost(index - lineStart, policy.line, "BagIt physical line bytes");
        assertAtMost(++physicalLines, Math.max(2, policy.rows), "BagIt tag physical lines");
        if (bytes[index] === 13 && bytes[index + 1] === 10) index++;
        lineStart = index + 1;
      }
    }
    if (lineStart < bytes.length) {
      assertAtMost(bytes.length - lineStart, policy.line, "BagIt physical line bytes");
      assertAtMost(++physicalLines, Math.max(2, policy.rows), "BagIt tag physical lines");
    }
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw invalid("Malformed UTF8 in BagIt tag metadata.");
    }
    const resultLines = text.split(/\r\n|\r|\n/);
    if (resultLines.at(-1) === "") resultLines.pop();
    return resultLines;
  }
  const declaration = await lines("bagit.txt");
  if (
    declaration.length !== 2 || !/^BagIt-Version: /i.test(declaration[0]!) ||
    !/^Tag-File-Character-Encoding: /i.test(declaration[1]!)
  ) throw invalid("BagIt declaration requires exactly two ordered declaration fields.");
  if (declaration[0]!.slice(15) !== "1.0") throw unsupported("Only BagIt version 1.0 is supported.");
  if (declaration[1]!.slice(29).toLowerCase() !== "utf-8") {
    throw unsupported("Only UTF-8 BagIt tag encoding is supported.");
  }
  const manifestNames = files.filter((file) =>
    !file.path.includes("/") && /^(?:tag)?manifest-[a-z0-9]+\.txt$/.test(file.path)
  );
  assertAtMost(manifestNames.length, policy.manifests, "BagIt manifests");
  // Names beginning the reserved manifest prefixes may not hide malformed algorithms as opaque tags.
  for (const file of files) {
    if (
      !file.path.includes("/") && /^(?:tag)?manifest-/.test(file.path) &&
      !manifestNames.some((manifest) => manifest.path === file.path)
    ) throw invalid("Malformed BagIt manifest filename.");
  }
  if (!manifestNames.some((file) => file.path.startsWith("manifest-"))) {
    throw invalid("BagIt requires at least one payload manifest.");
  }
  const manifests: BagitManifestType[] = [];
  for (const file of manifestNames) {
    const tag = file.path.startsWith("tagmanifest-");
    const algorithm = file.path.slice(tag ? 12 : 9, -4);
    const entries: BagitRowType[] = [];
    const seen = new Set<string>();
    for (const line of await lines(file.path)) {
      row();
      const match = /^([0-9a-fA-F]+)[ \t]+(.+)$/.exec(line);
      if (!match) throw invalid("Malformed BagIt manifest row.");
      const encodedPath = match[2]!;
      const path = decodePath(encodedPath);
      admitPath(path, policy.path);
      if (seen.has(path)) throw invalid("Duplicate decoded path in a BagIt manifest.");
      seen.add(path);
      if (!tag && !path.startsWith("data/")) throw invalid("Payload manifest reference must remain inside data/.");
      if (tag && (path === "data" || path.startsWith("data/") || /^tagmanifest-[a-z0-9]+\.txt$/.test(path))) {
        throw invalid("Tag manifests must not reference payload or tagmanifest files.");
      }
      const checksum = match[1]!.toLowerCase();
      if ((algorithm === "sha256" && checksum.length !== 64) || (algorithm === "sha512" && checksum.length !== 128)) {
        throw invalid("Incorrect BagIt checksum length.");
      }
      if (paths.get(path) === "directory") throw invalid("BagIt manifests must not reference directories.");
      entries.push(Object.freeze({ path, encodedPath, checksum }));
    }
    manifests.push(
      Object.freeze({
        id: manifests.length,
        path: file.path,
        kind: tag ? "tag" : "payload",
        algorithm,
        rows: Object.freeze(entries),
      }),
    );
  }
  const pendingInfo: { label: string; values: string[] }[] = [];
  if (sources.has("bag-info.txt")) {
    for (const line of await lines("bag-info.txt")) {
      row();
      if (/^[ \t]/.test(line)) {
        if (!pendingInfo.length) throw invalid("BagIt metadata continuation has no preceding field.");
        pendingInfo[pendingInfo.length - 1]!.values.push(line.replace(/^[ \t]+/, ""));
      } else {
        const match = /^([^:\r\n]+):[ \t](.*)$/.exec(line);
        if (!match || /^[ \t]|[ \t]$/.test(match[1]!)) throw invalid("Malformed BagIt metadata field.");
        pendingInfo.push({ label: match[1]!, values: [match[2]!] });
      }
    }
  }
  const info: BagitFieldType[] = pendingInfo.map((field) => ({ label: field.label, value: field.values.join("\n") }));
  const oxum = info.filter((field) => field.label.toLowerCase() === "payload-oxum");
  if (oxum.length > 1 || (oxum.length && !/^\d+\.\d+$/.test(oxum[0]!.value))) {
    throw invalid("Payload-Oxum must be a single decimal byte-count.file-count value.");
  }
  const fetch: BagitFetchType[] = [];
  const fetched = new Set<string>();
  if (sources.has("fetch.txt")) {
    for (const line of await lines("fetch.txt")) {
      row();
      const match = /^(\S+)[ \t]+(\d+|-)[ \t]+(.+)$/.exec(line);
      if (
        !match || !/^[a-zA-Z][a-zA-Z0-9+.-]*:[A-Za-z0-9\-._~:/?\[\]@!$&'()*+,;=%]*$/.test(match[1]!) ||
        /%(?![0-9A-Fa-f]{2})/.test(match[1]!)
      ) {
        throw invalid("Malformed BagIt fetch declaration.");
      }
      const path = decodePath(match[3]!);
      admitPath(path, policy.path);
      if (!path.startsWith("data/") || paths.get(path) === "directory" || fetched.has(path)) {
        throw invalid("Fetch entries must have distinct payload paths.");
      }
      fetched.add(path);
      fetch.push(Object.freeze({ url: match[1]!, length: match[2] === "-" ? null : match[2]!, path }));
    }
  }
  const issues: { code: BagitCoverageType["issues"][number]["code"]; path: string; manifest?: string }[] = [];
  function issue(code: BagitCoverageType["issues"][number]["code"], path: string, manifest?: string): void {
    row();
    issues.push(Object.freeze({ code, path, ...(manifest === undefined ? {} : { manifest }) }));
  }
  const payload = files.filter((file) => file.path.startsWith("data/"));
  const payloadManifests = manifests.filter((manifest) => manifest.kind === "payload");
  const listedPaths = manifests.map((manifest) => new Set(manifest.rows.map((entry) => entry.path)));
  for (const manifest of manifests) {
    const listed = listedPaths[manifest.id]!;
    for (const entry of manifest.rows) if (!sources.has(entry.path)) issue("missing-file", entry.path, manifest.path);
    if (manifest.kind === "payload") {
      for (const file of payload) if (!listed.has(file.path)) issue("unlisted-payload", file.path, manifest.path);
    } else {
      for (const required of payloadManifests) {
        if (!listed.has(required.path)) issue("missing-tag-reference", required.path, manifest.path);
      }
    }
  }
  for (const entry of fetch) {
    for (const manifest of payloadManifests) {
      if (!listedPaths[manifest.id]!.has(entry.path)) {
        issue("fetch-not-manifested", entry.path, manifest.path);
      }
    }
    const source = sources.get(entry.path);
    if (source && entry.length !== null && BigInt(source.size) !== BigInt(entry.length)) {
      issue("fetch-size-mismatch", entry.path);
    }
  }
  if (oxum.length) {
    const bytes = payload.reduce((sum, file) => sum + BigInt(file.size), 0n);
    const [declaredBytes, declaredFiles] = oxum[0]!.value.split(".");
    if (BigInt(declaredBytes!) !== bytes || BigInt(declaredFiles!) !== BigInt(payload.length)) {
      issue("oxum-mismatch", "bag-info.txt");
    }
  }
  return Object.freeze(
    new Archive({
      files: Object.freeze(files),
      manifests: Object.freeze(manifests),
      info: Object.freeze(info.map((field) => Object.freeze(field))),
      fetch: Object.freeze(fetch),
      coverage: Object.freeze({
        scope: "supplied-inventory",
        dataDirectoryPresent: paths.get("data") === "directory",
        issues: Object.freeze(issues),
      }),
      work: ledger.inspect(),
      sources,
      chunk: policy.chunk,
    }),
  );
}

export type {
  BagitArchive,
  BagitCoverageType,
  BagitFetchType,
  BagitFieldType,
  BagitFileType,
  BagitInputType,
  BagitManifestType,
  BagitOpenOptionsType,
  BagitReadOptionsType,
  BagitReadType,
  BagitRowType,
  BagitVerificationType,
  BagitVerifyOptionsType,
} from "./types.ts";
