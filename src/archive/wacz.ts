/** Open a plain CDXJ index and its stored gzip records inside one WACZ package. @module */
import { z } from "zod";
import { ArchiveError, integer, invalid, unsupported } from "./record.ts";
import { openZip } from "./zip.ts";
import { parseCdxj } from "./wacz/cdxj.ts";
import type { CdxjRecordType } from "./wacz/cdxj.ts";
import { openWarcGzipRecord } from "./warc/gzip.ts";
import type { WarcArchiveType } from "./warc.ts";
import type { ByteSourceType } from "../source.ts";

export type { ByteSourceType, SourceReadOptionsType } from "../source.ts";
export type { CdxjRecordType } from "./wacz/cdxj.ts";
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
} from "./warc/gzip.ts";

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
}

/**
 * Open a WACZ 1.1.1 package using one explicitly named plain CDXJ index.
 *
 * The manifest must name the index and each referenced WARC file at its exact ZIP
 * path and size. Read a capture by ordinal. Its stored ZIP member is accessed by
 * range and the selected gzip record is verified before it is returned.
 * Manifest hashes are declarations. This operation does not authenticate the
 * package, read pages, or resolve compressed CDXJ indexes or revisit records.
 */
export async function openWacz(
  source: ByteSourceType,
  indexPath: string,
  options: WaczOptionsType = {},
): Promise<WaczIndexType> {
  const { signal, maxTextBytes = 4 * 1024 * 1024, maxRecords = 10_000, maxRecordBytes = 16 * 1024 * 1024 } = options;
  integer(maxTextBytes, "WACZ text byte limit");
  integer(maxRecords, "WACZ capture limit");
  integer(maxRecordBytes, "WARC record byte limit");
  if (!/^indexes\/[A-Za-z0-9._-]+\.cdxj$/u.test(indexPath)) throw new TypeError("Choose a plain WACZ CDXJ index path.");
  const cancellation = signal === undefined ? {} : { signal };
  const zip = await openZip(source, cancellation);
  const files = new Map<string, (typeof zip.entries)[number]>();
  for (const entry of zip.entries) {
    if (entry.directory) continue;
    if (files.has(entry.name)) invalid("WACZ contains duplicate ZIP file names.");
    files.set(entry.name, entry);
  }
  async function readText(path: string): Promise<string> {
    const entry = files.get(path);
    if (!entry || entry.encrypted || entry.kind !== "file") {
      invalid(`WACZ text file is missing or unreadable: ${path}.`);
    }
    if (entry.size > maxTextBytes) throw new ArchiveError("budget-exceeded", "WACZ text file exceeds its byte limit.");
    const { bytes } = await zip.read(entry.id, { verify: true, maxOutputBytes: maxTextBytes });
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  }
  const manifest = ManifestSchema.safeParse(JSON.parse(await readText("datapackage.json")));
  if (!manifest.success) invalid("Invalid WACZ 1.1.1 manifest resource declarations.");
  const sizes = new Map<string, number>();
  for (const resource of manifest.data.resources) {
    if (sizes.has(resource.path)) invalid("WACZ manifest contains duplicate resource paths.");
    sizes.set(resource.path, resource.bytes);
  }
  const index = files.get(indexPath);
  if (index === undefined || sizes.get(indexPath) !== index.size) {
    invalid("WACZ manifest does not bind the selected index.");
  }
  const captures = Object.freeze(parseCdxj(await readText(indexPath), { maxCharacters: maxTextBytes, maxRecords }));
  return {
    captures,
    async openRecord(ordinal) {
      integer(ordinal, "WACZ capture ordinal");
      const capture = captures[ordinal];
      if (!capture) throw new RangeError("WACZ capture ordinal is out of range.");
      if (!/^[A-Za-z0-9._-]+\.warc\.gz$/u.test(capture.filename)) {
        unsupported("WACZ requires a simple gzip WARC filename in the archive directory.");
      }
      const path = `archive/${capture.filename}`;
      const file = files.get(path);
      if (!file || sizes.get(path) !== file.size) invalid("WACZ capture does not resolve to a manifest resource.");
      if (file.encrypted || file.kind !== "file" || file.method !== 0) {
        unsupported("Indexed WACZ capture reads require an unencrypted STORED WARC member.");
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
