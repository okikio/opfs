/** The opened cabinet: NONE and MSZIP file reads. @module */
import type { ByteSource } from "../../source.ts";
import { readMszip } from "../../codec/mszip.ts";
import { assertInteger, FormatBudget } from "../../format/budget.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type {
  CabArchive,
  CabBlockReadType,
  CabEntryType,
  CabFolderType,
  CabReadOptionsType,
  CabReadType,
} from "./types.ts";
import { parity } from "./parity.ts";

/** What `openCab` hands to the archive. */
export interface ArchiveStateType {
  /** The caller's source with `read` bound to it. Identity and stability are copied when the cabinet opens. */
  readonly snapshot: ByteSource;
  /** The open signal. A read signal can add cancellation but cannot replace it. */
  readonly signal: AbortSignal | undefined;
  /** Charges the archive's own ledger and the caller's open ledger. Every read charges it. */
  readonly lifetime: FormatLedger;
  /** The caller's open ledger. A read ledger that is the same object is not charged twice. */
  readonly opening: FormatLedger | undefined;
  readonly entries: readonly CabEntryType[];
  readonly folders: readonly CabFolderType[];
  /** Bytes 4..8 of each CFDATA header, by block ID; the block checksum covers them after the payload. */
  readonly suffixes: readonly Uint8Array[];
  readonly work: FormatWorkType;
}

/** The value `openCab` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements CabArchive {
  readonly entries: readonly CabEntryType[];
  readonly folders: readonly CabFolderType[];
  readonly work: FormatWorkType;
  readonly source: CabArchive["source"];
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    this.#state = state;
    this.entries = Object.freeze(state.entries);
    this.folders = Object.freeze(state.folders);
    this.work = state.work;
    this.source = Object.freeze({
      ...(state.snapshot.identity === undefined ? {} : { identity: state.snapshot.identity }),
      stability: state.snapshot.stability ?? "unverified",
    });
  }

  async read(id: number, readOptions: CabReadOptionsType = {}): Promise<CabReadType> {
    const { entries, folders, snapshot, lifetime, suffixes, signal: archiveSignal, opening: openingLedger } =
      this.#state;
    readOptions = { ...readOptions };
    const maxDeflateBlocks = readOptions.maxDeflateBlocks ?? 8192;
    assertInteger(maxDeflateBlocks, "MSZIP DEFLATE block limit");
    if (maxDeflateBlocks > 65536) throw new RangeError("MSZIP DEFLATE block limit exceeds 65536.");
    assertInteger(id, "Entry ID");
    const entry = entries[id];
    if (!entry) throw new RangeError("CAB entry ID does not exist.");
    const folder = folders[entry.folderId]!;
    if (folder.compressionCode !== 0 && folder.compressionCode !== 1) {
      throw unsupported("Only exact NONE and MSZIP CAB folder payloads can be read.");
    }
    if (folder.blockReserveBytes !== 0) {
      throw unsupported("CAB CFDATA reserved-area checksum scope is not supported for payload reads.");
    }
    const offset = readOptions.offset ?? 0;
    const length = readOptions.length ?? entry.size - offset;
    assertInteger(offset, "Member offset");
    assertInteger(length, "Member length");
    if (offset > entry.size || length > entry.size - offset) {
      throw new RangeError("CAB requested member range exceeds file.");
    }
    const start = entry.folderOffset + offset;
    const end = start + length;
    const selected = length === 0
      ? []
      : folder.blocks.filter((block) => block.folderOffset < end && block.folderOffset + block.size > start);
    const compressed = folder.compressionCode === 1;
    const required = compressed && selected.length > 0
      ? folder.blocks.filter((block) => block.folderOffset < end)
      : selected;
    const verify = readOptions.verify ?? true;
    // An operation signal may add cancellation authority but cannot replace opening authority.
    const signals = [archiveSignal, readOptions.signal].filter((signal): signal is AbortSignal => !!signal);
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    signal?.throwIfAborted();
    const extra = readOptions.ledger;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        lifetime.reserve(kind, count);
        if (extra && extra !== openingLedger) extra.reserve(kind, count);
      },
      inspect: () => lifetime.inspect(),
    };
    // The complete known source/request cost is reserved below before allocating output.
    // Actual reads consume that admission locally without charging external ledgers twice.
    const readBudget = new FormatBudget(snapshot, {
      ...readOptions,
      ledger: {
        reserve(kind, count) {
          if (kind !== "sourceBytes" && kind !== "requests") ledger.reserve(kind, count);
        },
        inspect: () => ledger.inspect(),
      },
    }, signal);
    let workLength = 0;
    let sourceLength = 0;
    for (const block of required) {
      const decoded = compressed
        ? block.size + (block === required.at(-1) ? 0 : Math.min(32768, block.folderOffset + block.size))
        : verify && block.checksum !== 0
        ? block.size
        : Math.min(end, block.folderOffset + block.size) - Math.max(start, block.folderOffset);
      workLength += decoded;
      sourceLength += compressed ? block.storedSize : decoded;
    }
    if (sourceLength > readBudget.limits.maxSourceBytes || required.length > readBudget.limits.maxRequests) {
      throw new FormatError("budget-exceeded", "CAB selected block work exceeds source limits.");
    }
    ledger.reserve("sourceBytes", sourceLength);
    ledger.reserve("requests", required.length);
    readBudget.output(length);
    readBudget.decoded(workLength);
    signal?.throwIfAborted();
    const bytes = new Uint8Array(length);
    const evidence: CabBlockReadType[] = [];
    let history = new Uint8Array(0);
    let deflateBlocks = 0;
    for (const block of required) {
      const from = Math.max(start, block.folderOffset);
      const until = Math.min(end, block.folderOffset + block.size);
      const check = verify && block.checksum !== 0;
      const readAt = compressed || check ? block.folderOffset : from;
      const body = await readBudget.read(
        compressed ? block.offset : block.offset + readAt - block.folderOffset,
        compressed ? block.storedSize : check ? block.size : until - from,
      );
      if (check && parity(suffixes[block.id]!, parity(body)) !== block.checksum) {
        throw new FormatError("checksum-mismatch", "CAB required block parity checksum mismatch.");
      }
      const decoded = compressed
        ? readMszip(body, block.size, history, signal, () => {
          if (deflateBlocks === maxDeflateBlocks) {
            throw new FormatError("budget-exceeded", "MSZIP cumulative DEFLATE block limit exceeded.");
          }
          deflateBlocks++;
        })
        : body;
      if (until > from) bytes.set(decoded.subarray(from - readAt, until - readAt), from - start);
      if (compressed && block !== required.at(-1)) {
        const next = new Uint8Array(Math.min(32768, history.length + decoded.length));
        const retained = Math.max(0, next.length - decoded.length);
        next.set(history.subarray(history.length - retained));
        next.set(decoded.subarray(Math.max(0, decoded.length - next.length)), retained);
        history = next;
      }
      evidence.push(
        Object.freeze({
          blockId: block.id,
          role: block.folderOffset < end && block.folderOffset + block.size > start ? "covering" : "history",
          status: block.checksum === 0 ? "checksum-absent" : check ? "checksum-verified" : "pending",
        }),
      );
    }
    signal?.throwIfAborted();
    return {
      bytes,
      deflateBlocks,
      blocks: Object.freeze(evidence),
      work: readBudget.inspect(),
      integrity: evidence.length > 0 && evidence.every((block) => block.status === "checksum-verified")
        ? "block-checksum-verified"
        : evidence.some((block) => block.status === "pending")
        ? "pending"
        : "none",
    };
  }
}
