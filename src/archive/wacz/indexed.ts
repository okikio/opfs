/** Open a plain CDXJ index and its stored gzip records inside one WACZ package. @module */
import { z } from "zod";
import { ArchiveError, invalid, unsupported } from "../error.ts";
import { assertInteger } from "../budget.ts";
import { Sha256 } from "../../hash.ts";
import { openZip } from "../zip/mod.ts";
import { parseCdxj } from "./cdxj.ts";
import type { CdxjRecordType } from "./cdxj.ts";
import { openWarcGzipRecord } from "../warc/range.ts";
import type { WarcArchiveType } from "../warc/mod.ts";
import type { ByteSourceType } from "../../source.ts";

export type { ByteSourceType, SourceReadOptionsType } from "../../source.ts";
export type { CdxjRecordType } from "./cdxj.ts";
export type {
  ArchiveLedgerType,
  ArchiveLimitsType,
  ArchiveWorkType,
  WarcArchiveType,
  WarcEntryType,
  WarcFieldType,
  WarcReadOptionsType,
  WarcReadType,
  WarcVerificationType,
  WarcVerifyOptionsType,
} from "../warc/range.ts";

/** Directories and resources remain a bounded set owned by the opened ZIP. */
const ManifestSchema = z.object({
  profile: z.literal("data-package"),
  wacz_version: z.literal("1.1.1"),
  resources: z.array(z.object({
    path: z.string().min(1),
    bytes: z.number().int().nonnegative(),
    hash: z.string().regex(/^sha256:[0-9a-f]{64}$/iu),
  })),
});

/** Resource admission for one selected plain index and its record previews. */
export interface WaczOptionsType {
  /** Stops package opening and subsequent record reads. */
  readonly signal?: AbortSignal;
  /** Maximum bytes for the manifest or index, each. Defaults to 4 MiB. */
  readonly maxTextBytes?: number;
  /** Maximum retained CDXJ rows. Defaults to 10,000. */
  readonly maxRecords?: number;
  /** Maximum decoded bytes retained for one WARC record. Defaults to 16 MiB. */
  readonly maxRecordBytes?: number;
}

/** A selected index and an operation that resolves its rows within the same ZIP. */
export interface WaczIndexType {
  /** Plain CDXJ captures in index order. */
  readonly captures: readonly CdxjRecordType[];
  /** Open the gzip record at the zero-based capture index. */
  openRecord(index: number): Promise<WarcArchiveType>;
  /** Check one complete resource against the SHA-256 declaration in the manifest. */
  verifyResource(path: string): Promise<void>;
}

/**
 * Open a WACZ 1.1.1 package using one explicitly named plain CDXJ index.
 *
 * The manifest must name the index and each referenced WARC file at its exact ZIP
 * path and size. Read a capture by ordinal. Its stored ZIP member is accessed by
 * range and the selected gzip record is verified before it is returned.
 * Call verifyResource to check a complete manifest resource. The manifest itself
 * is not authenticated. Pages, compressed indexes, and revisit records are separate profiles.
 */
export async function openWaczIndex(
  source: ByteSourceType,
  indexPath: string,
  options: WaczOptionsType = {},
): Promise<WaczIndexType> {
  const { signal, maxTextBytes = 4 * 1024 * 1024, maxRecords = 10_000, maxRecordBytes = 16 * 1024 * 1024 } = options;
  assertInteger(maxTextBytes, "WACZ text byte limit");
  assertInteger(maxRecords, "WACZ capture limit");
  assertInteger(maxRecordBytes, "WARC record byte limit");
  if (!/^indexes\/[A-Za-z0-9._-]+\.cdxj$/u.test(indexPath)) throw new TypeError("Choose a plain WACZ CDXJ index path.");
  const cancellation = signal === undefined ? {} : { signal };
  const zip = await openZip(source, cancellation);
  const files = new Map<string, (typeof zip.entries)[number]>();
  for (const entry of zip.entries) {
    if (entry.directory) continue;
    if (files.has(entry.name)) throw invalid("WACZ contains duplicate ZIP file names.");
    files.set(entry.name, entry);
  }
  async function readText(path: string): Promise<string> {
    const entry = files.get(path);
    if (!entry || entry.encrypted || entry.kind !== "file") {
      throw invalid(`WACZ text file is missing or unreadable: ${path}.`);
    }
    if (entry.size > maxTextBytes) throw new ArchiveError("budget-exceeded", "WACZ text file exceeds its byte limit.");
    const { bytes } = await zip.read(entry.id, { verify: true, maxOutputBytes: maxTextBytes });
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  const manifest = ManifestSchema.safeParse(JSON.parse(await readText("datapackage.json")));
  if (!manifest.success) throw invalid("Invalid WACZ 1.1.1 manifest resource declarations.");
  const resources = new Map<string, (typeof manifest.data.resources)[number]>();
  for (const resource of manifest.data.resources) {
    if (resources.has(resource.path)) throw invalid("WACZ manifest contains duplicate resource paths.");
    resources.set(resource.path, resource);
  }
  const index = files.get(indexPath);
  if (index === undefined || resources.get(indexPath)?.bytes !== index.size) {
    throw invalid("WACZ manifest does not bind the selected index.");
  }
  const captures = Object.freeze(parseCdxj(await readText(indexPath), { maxCharacters: maxTextBytes, maxRecords }));
  return {
    captures,
    async verifyResource(path) {
      const file = files.get(path);
      const resource = resources.get(path);
      if (!file || !resource || file.size !== resource.bytes) {
        throw invalid("WACZ resource is missing or its size differs.");
      }
      if (file.encrypted || file.kind !== "file") throw unsupported("WACZ resource cannot be verified as a file.");
      const hash = new Sha256();
      if (file.method === 0 && file.size !== 0) {
        // A stored member supports direct ranges, so verification holds one chunk at a time.
        for (let offset = 0; offset < file.size; offset += 65536) {
          const length = Math.min(file.size - offset, 65536);
          hash.update((await zip.read(file.id, { offset, length, verify: false })).bytes);
        }
      } else {
        // Decoding every compressed prefix would multiply work. The text ceiling
        // bounds the one complete read for non-STORED resources.
        hash.update((await zip.read(file.id, { verify: true, maxOutputBytes: maxTextBytes })).bytes);
      }
      signal?.throwIfAborted();
      if ("sha256:" + hash.hex() !== resource.hash.toLowerCase()) {
        throw new ArchiveError("checksum-mismatch", "WACZ resource SHA-256 differs from its manifest.");
      }
    },
    async openRecord(ordinal) {
      assertInteger(ordinal, "WACZ capture ordinal");
      const capture = captures[ordinal];
      if (!capture) throw new RangeError("WACZ capture ordinal is out of range.");
      if (!/^[A-Za-z0-9._-]+\.warc\.gz$/u.test(capture.filename)) {
        throw unsupported("WACZ requires a simple gzip WARC filename in the archive directory.");
      }
      const path = `archive/${capture.filename}`;
      const file = files.get(path);
      if (!file || resources.get(path)?.bytes !== file.size) {
        throw invalid("WACZ capture does not resolve to a manifest resource.");
      }
      if (file.encrypted || file.kind !== "file" || file.method !== 0) {
        throw unsupported("Indexed WACZ capture reads require an unencrypted STORED WARC member.");
      }
      return await openWarcGzipRecord(
        {
          size: file.size,
          stability: "caller",
          async read(offset, length) {
            return (await zip.read(file.id, { offset, length, verify: false })).bytes;
          },
        },
        { offset: capture.offset, length: capture.length },
        { ...cancellation, maxOutputBytes: maxRecordBytes },
      );
    },
  };
}
