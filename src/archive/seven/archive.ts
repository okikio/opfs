/** The opened 7z archive: COPY and LZMA member reads. @module */
import { codecPolicy, decode } from "./decode.ts";
import { add } from "./cursor.ts";
import type {
  SevenArchive,
  SevenCheckType,
  SevenEntryType,
  SevenFolderType,
  SevenOpenOptionsType,
  SevenPackType,
  SevenReadOptionsType,
  SevenReadType,
} from "./types.ts";
import { assertInteger, FormatBudget } from "../../format/budget.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import { crc32 } from "../../hash.ts";

/** What `openSeven` hands to the archive. */
export interface ArchiveStateType {
  /** The caller's source with `read` bound to it. Identity and stability are copied when the archive opens. */
  readonly snapshot: ByteSource;
  /** Open signal and LZMA policy. A read signal can add cancellation but cannot replace the open signal. */
  readonly options: Pick<SevenOpenOptionsType, "signal" | "lzma">;
  /** Charges the archive's own ledger and the caller's open ledger. Every read charges it. */
  readonly lifetime: FormatLedger;
  /** The caller's open ledger. A read ledger that is the same object is not charged twice. */
  readonly opening: FormatLedger | undefined;
  /** Validated directory entries by archive ID. */
  readonly entries: readonly SevenEntryType[];
  /** Validated decoder graphs referenced by directory entries. */
  readonly folders: readonly SevenFolderType[];
  /** Addressable encoded extents referenced by decoder graphs. */
  readonly packs: readonly SevenPackType[];
  /** Header integrity evidence recorded during opening. */
  readonly headers: SevenArchive["headers"];
  /** Opening work only. Member reads report their own work. */
  readonly work: FormatWorkType;
}

/** The value `openSeven` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements SevenArchive {
  readonly entries: readonly SevenEntryType[];
  readonly folders: readonly SevenFolderType[];
  readonly packs: readonly SevenPackType[];
  readonly headers: SevenArchive["headers"];
  readonly work: FormatWorkType;
  readonly source: SevenArchive["source"];
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    this.#state = state;
    this.entries = Object.freeze(state.entries);
    this.folders = Object.freeze(state.folders);
    this.packs = Object.freeze(state.packs);
    this.headers = state.headers;
    this.work = state.work;
    this.source = Object.freeze({
      ...(state.snapshot.identity === undefined ? {} : { identity: state.snapshot.identity }),
      stability: state.snapshot.stability ?? "unverified",
    });
  }

  async read(id: number, readOptions: SevenReadOptionsType = {}): Promise<SevenReadType> {
    const { entries, folders: publicFolders, packs, snapshot, lifetime, options, opening: openingLedger } = this.#state;
    const active = options.signal && readOptions.signal
      ? AbortSignal.any([options.signal, readOptions.signal])
      : options.signal ?? readOptions.signal;
    // Charge lifetime work once, even if the caller passes the same ledger again for this read.
    const extra = readOptions.ledger;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        lifetime.reserve(kind, count);
        if (extra && extra !== openingLedger) extra.reserve(kind, count);
      },
      inspect: () => lifetime.inspect(),
    };
    readOptions = { ...readOptions, ledger, ...(active === undefined ? {} : { signal: active }) };
    assertInteger(id, "Entry ID");
    const entry = entries[id];
    if (!entry) throw new RangeError("7z entry ID does not exist.");
    if (!entry.readable || entry.kind !== "file") {
      throw unsupported("7z payload requires a regular supported single-substream file or an empty file.");
    }
    const offset = readOptions.offset ?? 0;
    const length = readOptions.length ?? entry.size - offset;
    assertInteger(offset, "Member offset");
    assertInteger(length, "Member length");
    if (offset > entry.size || length > entry.size - offset) {
      throw new RangeError("7z requested range exceeds the file.");
    }
    const checks: { scope: SevenCheckType["scope"]; crc: number }[] = [];
    const item = entry.folderId === undefined ? undefined : publicFolders[entry.folderId];
    const pack = item === undefined ? undefined : packs[item.packId];
    if (pack?.crc !== undefined) checks.push({ scope: "pack", crc: pack.crc });
    if (item?.crc !== undefined) checks.push({ scope: "folder", crc: item.crc });
    if (entry.crc !== undefined && entry.crcSource !== "folder") checks.push({ scope: "substream", crc: entry.crc });
    const readBudget = new FormatBudget(snapshot, readOptions, readOptions.signal);
    // A compressed interval may finish before the payload needed for a full verification receipt.
    if (item && pack && item.coders[0]!.method !== "00") {
      const result = await decode(
        snapshot,
        pack,
        item.coders[0]!,
        entry.size,
        offset,
        length,
        readOptions.verify ?? true,
        readBudget,
        { ...options.lzma, ...codecPolicy(readOptions.lzma) },
        readOptions.signal,
      );
      const verified = (readOptions.verify ?? true) && result.complete;
      if (verified) {
        for (const check of checks) {
          if (check.crc !== (check.scope === "pack" ? result.packed : result.plain)) {
            throw new FormatError("checksum-mismatch", "7z compressed member CRC mismatch.");
          }
        }
      }
      return {
        bytes: result.bytes,
        decoding: result.complete ? "complete" : "prefix",
        integrity: checks.length === 0 ? "none" : verified ? "crc32-verified" : "pending",
        checks: Object.freeze(
          checks.map((check) =>
            Object.freeze({ ...check, status: verified ? "crc32-verified" as const : "pending" as const })
          ),
        ),
        work: readBudget.inspect(),
      };
    }
    const verify = (readOptions.verify ?? true) && checks.length > 0;
    // COPY has direct source offsets. Widen the fetch only when the declared CRC covers the full member.
    const workLength = verify ? entry.size : length;
    if (
      workLength > readBudget.limits.maxSourceBytes || Math.ceil(workLength / 65536) > readBudget.limits.maxRequests
    ) throw new FormatError("budget-exceeded", "7z selected COPY work exceeds source limits.");
    readBudget.output(length);
    readBudget.decoded(workLength);
    readOptions.signal?.throwIfAborted();
    const output = new Uint8Array(length);
    let state = 0xffffffff;
    const begin = verify ? 0 : offset;
    const end = verify ? entry.size : offset + length;
    for (let at = begin; at < end;) {
      const count = Math.min(65536, end - at);
      const chunk = await readBudget.read(add(pack!.offset, at), count);
      if (verify) state = crc32(chunk, state);
      const from = Math.max(at, offset);
      const until = Math.min(at + count, offset + length);
      if (until > from) output.set(chunk.subarray(from - at, until - at), from - offset);
      at += count;
    }
    if (verify && checks.some((check) => check.crc !== ((state ^ 0xffffffff) >>> 0))) {
      throw new FormatError("checksum-mismatch", "7z selected COPY extent CRC mismatch.");
    }
    return {
      bytes: output,
      integrity: checks.length === 0 ? "none" : verify ? "crc32-verified" : "pending",
      checks: Object.freeze(
        checks.map((check): SevenCheckType =>
          Object.freeze({ ...check, status: verify ? "crc32-verified" : "pending" })
        ),
      ),
      work: readBudget.inspect(),
    };
  }
}
