/** The opened XAR archive: member reads with optional digest checks, and stored member sources. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { unsupported } from "../../format/error.ts";
import type { FormatWorkType } from "../../format/budget.ts";
import type {
  XarArchive,
  XarChecksumStatusType,
  XarEntryType,
  XarOpenOptionsType,
  XarReadOptionsType,
  XarReadType,
} from "./types.ts";
import { algorithm, check, collect, inflate, unbzip, unlzma, unxz, XarBudget } from "./work.ts";
import type { DataType } from "./work.ts";

/** What `openXar` hands to the archive after it has parsed the TOC. */
export interface ArchiveStateType {
  /** The caller's source, with `read` bound to it. */
  readonly source: ByteSource;
  readonly options: XarOpenOptionsType;
  /** Charges the archive's aggregate ledger and the open ledger. */
  readonly reserve: (kind: keyof FormatWorkType, count: number) => void;
  /** The caller's `digest`, bound to the caller's SubtleCrypto. */
  readonly subtle: Pick<SubtleCrypto, "digest"> | undefined;
  readonly policy: { readonly verify: number; readonly member: number };
  /** The source offset where the heap starts. */
  readonly heap: number;
  readonly entries: readonly XarEntryType[];
  /** The data extent and digests of each entry, indexed like `entries`. */
  readonly data: readonly (DataType | undefined)[];
  readonly toc: XarArchive["toc"];
  readonly work: FormatWorkType;
}

/** The value `openXar` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements XarArchive {
  readonly format = "xar" as const;
  readonly profile = "apple-v1" as const;
  readonly entries: readonly XarEntryType[];
  readonly heapOffset: number;
  readonly toc: XarArchive["toc"];
  readonly provenance: XarArchive["provenance"];
  readonly work: FormatWorkType;
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    const { identity, stability } = state.source;
    this.#state = state;
    this.entries = state.entries;
    this.heapOffset = state.heap;
    this.toc = state.toc;
    this.provenance = Object.freeze({
      ...(identity === undefined ? {} : { identity }),
      stability: stability ?? "unverified",
    });
    this.work = state.work;
  }

  async read(id: number, call: XarReadOptionsType = {}): Promise<XarReadType> {
    const { options, subtle, policy, heap } = this.#state;
    call = { ...call };
    const item = this.#selected(id), extent = item.data?.extent;
    const size = extent?.size ?? 0, offset = call.offset ?? 0, length = call.length ?? size - offset;
    assertExtent(size, offset, length);
    const work = this.#operation(call), signal = call.signal ?? options.signal;
    signal?.throwIfAborted();
    const archived = item.data?.archived, extracted = item.data?.extracted;
    let a: XarChecksumStatusType = archived ? "pending" : "not-provided",
      e: XarChecksumStatusType = extracted ? "pending" : "not-provided";
    if (!extent) {
      work.output(length);
      return { bytes: new Uint8Array(), archived: a, extracted: e, work: work.inspect() };
    }
    const stored = extent.encoding === "application/octet-stream";
    const bzip = extent.encoding === "application/x-bzip2";
    const lzma = extent.encoding === "application/x-lzma";
    const xz = extent.encoding === "application/x-xz";
    if (!stored && !bzip && !lzma && !xz && extent.encoding !== "application/x-gzip") {
      throw unsupported(`XAR member encoding ${extent.encoding} is unsupported.`);
    }
    const verify = call.verify !== false && (!!archived || !!extracted);
    if (verify) {
      if (!subtle) throw unsupported("XAR member verification requires caller-supplied SubtleCrypto.");
      for (const digest of [archived, extracted]) if (digest) algorithm(digest.algorithm);
      if (archived) assertAtMost(extent.length, policy.verify, "XAR verification bytes");
      if (extracted) assertAtMost(size, policy.verify, "XAR verification bytes");
    }
    const complete = verify || !stored;
    if (complete) assertAtMost(extent.length, (xz ? 32 : 64) * 1024 * 1024, "XAR stored member implementation bytes");
    const decodeBytes = complete ? size : length;
    if (complete) assertAtMost(size, policy.member, "XAR decoded member");
    // Admit output and decoded/hash work before acquiring member buffers or source ranges.
    work.output(length);
    work.decoded(decodeBytes + (verify && archived ? extent.length : 0) + (verify && extracted ? size : 0));
    const packed = await collect(
      work,
      heap + extent.offset + (complete ? 0 : offset),
      complete ? extent.length : length,
    );
    let bytes = packed;
    if (bzip) bytes = await unbzip(packed, size, work, signal);
    else if (lzma) bytes = await unlzma(packed, size, work, signal);
    else if (xz) bytes = await unxz(packed, size, work, signal);
    else if (!stored) bytes = await inflate(packed, size, signal);
    if (verify && archived) {
      await check(packed, archived, subtle!, signal);
      a = "verified";
    }
    if (verify && extracted) {
      await check(bytes, extracted, subtle!, signal);
      e = "verified";
    }
    signal?.throwIfAborted();
    return {
      bytes: complete ? bytes.slice(offset, offset + length) : bytes,
      archived: a,
      extracted: e,
      work: work.inspect(),
    };
  }

  source(id: number, call: Omit<XarReadOptionsType, "verify"> = {}): ByteSource {
    const { options, source: { identity, stability } } = this.#state;
    call = { ...call };
    const item = this.#selected(id), extent = item.data?.extent;
    if (extent && extent.encoding !== "application/octet-stream") {
      throw unsupported("Only stored XAR members expose random-access sources.");
    }
    const size = extent?.size ?? 0, offset = call.offset ?? 0, length = call.length ?? size - offset;
    assertExtent(size, offset, length);
    const total = createFormatLedger(call), captured = call, read = this.read.bind(this);
    const capturedSignal = captured.signal ?? options.signal;
    return Object.freeze({
      size: length,
      ...(identity === undefined
        ? {}
        : { identity: JSON.stringify([identity, "xar-apple-v1", id, extent?.offset ?? null, offset, length]) }),
      ...(stability === undefined ? {} : { stability }),
      async read(at: number, count: number, readOptions: { signal?: AbortSignal } = {}) {
        assertExtent(length, at, count);
        const signal = capturedSignal && readOptions.signal
          ? AbortSignal.any([capturedSignal, readOptions.signal])
          : readOptions.signal ?? capturedSignal;
        return (await read(id, {
          ...captured,
          offset: offset + at,
          length: count,
          verify: false,
          ledger: {
            reserve(kind, value) {
              total.reserve(kind, value);
              if (captured.ledger && captured.ledger !== options.ledger) captured.ledger.reserve(kind, value);
            },
            inspect: () => total.inspect(),
          },
          ...(signal ? { signal } : {}),
        })).bytes;
      },
    });
  }

  /** The regular file `id` and its data. Links and directories fail; links are never followed. */
  #selected(id: number): { entry: XarEntryType; data?: DataType } {
    assertInteger(id, "XAR entry ID");
    const entry = this.entries[id];
    if (!entry) throw new RangeError("Unknown XAR entry ID.");
    if (entry.type !== "file") throw unsupported("XAR reads support regular files only; links are never followed.");
    const content = this.#state.data[id];
    return { entry, ...(content ? { data: content } : {}) };
  }

  /**
   * Builds the budget of one call. It charges the call's own limits, the archive's aggregate ledger and a call ledger
   * that is not the open ledger, so one ledger passed twice is charged once.
   */
  #operation(call: XarReadOptionsType): XarBudget {
    const { source, options, reserve } = this.#state;
    const local = createFormatLedger(call);
    return new XarBudget(source, call, call.signal ?? options.signal, (kind, count) => {
      local.reserve(kind, count);
      reserve(kind, count);
      if (call.ledger && call.ledger !== options.ledger) call.ledger.reserve(kind, count);
    });
  }
}
