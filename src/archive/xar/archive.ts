/** The opened XAR archive: member reads with optional digest checks, and stored member sources. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { invalid, unsupported } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type {
  XarArchive,
  XarBatchOptionsType,
  XarBatchSelectionType,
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
    const plan = this.#plan(id, { ...call });
    plan.reserve();
    return await plan.read();
  }

  async readBatch(
    selections: readonly XarBatchSelectionType[],
    call: XarBatchOptionsType = {},
  ): Promise<XarReadType[]> {
    if (!Array.isArray(selections)) throw new TypeError("XAR batch selections must be an array.");
    const count = selections.length;
    if (!Number.isInteger(count) || count < 1 || count > 64) {
      throw new RangeError("XAR batches require 1 to 64 selections.");
    }
    call = { ...call };
    const admission = createFormatLedger(call);
    const batch = createFormatLedger(call);
    const plans = [];
    for (let at = 0; at < count; at++) {
      const { id, offset, length, attribute } = selections[at]!;
      assertInteger(offset, "XAR batch offset");
      assertInteger(length, "XAR batch length");
      const plan = this.#plan(
        id,
        { ...call, offset, length, ...(attribute === undefined ? {} : { attribute }) },
        batch,
      );
      admission.reserve("outputBytes", length);
      admission.reserve("decodedBytes", plan.decoded);
      admission.reserve("sourceBytes", plan.packed);
      admission.reserve("requests", Math.ceil(plan.packed / 65536));
      plans.push(plan);
    }
    // Reserve each known member cost before any source access. The codec can
    // still charge additional work while decoding its admitted member.
    for (const plan of plans) plan.reserve();
    const results = [];
    for (const plan of plans) results.push(await plan.read());
    return results;
  }

  /** Capture one selection and its known work before contacting the source. */
  #plan(id: number, call: XarReadOptionsType, batch?: FormatLedger) {
    const { options, subtle, policy, heap } = this.#state;
    const item = this.#selected(id, call.attribute), extent = item.data?.extent;
    const size = extent?.size ?? 0, offset = call.offset ?? 0, length = call.length ?? size - offset;
    assertExtent(size, offset, length);
    const work = this.#operation(call, batch), signal = call.signal ?? options.signal;
    signal?.throwIfAborted();
    const archived = item.data?.archived, extracted = item.data?.extracted;
    let a: XarChecksumStatusType = archived ? "pending" : "not-provided",
      e: XarChecksumStatusType = extracted ? "pending" : "not-provided";
    if (!extent) {
      return {
        packed: 0,
        decoded: 0,
        reserve: () => work.output(length),
        read: () => {
          signal?.throwIfAborted();
          return Promise.resolve({ bytes: new Uint8Array(), archived: a, extracted: e, work: work.inspect() });
        },
      };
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
    const packedLength = complete ? extent.length : length;
    const packedOffset = heap + extent.offset + (complete ? 0 : offset);
    const decoded = decodeBytes + (verify && archived ? extent.length : 0) + (verify && extracted ? size : 0);
    return {
      packed: packedLength,
      decoded,
      reserve() {
        work.output(length);
        work.decoded(decoded);
        work.admitSource(packedLength, Math.ceil(packedLength / 65536));
      },
      async read() {
        signal?.throwIfAborted();
        const packed = await collect(work, packedOffset, packedLength, true);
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
      },
    };
  }

  source(id: number, call: Omit<XarReadOptionsType, "verify"> = {}): ByteSource {
    const { options, source: { identity, stability } } = this.#state;
    call = { ...call };
    const item = this.#selected(id, call.attribute), extent = item.data?.extent;
    if (extent && extent.encoding !== "application/octet-stream") {
      throw unsupported("Only stored XAR members expose random-access sources.");
    }
    const size = extent?.size ?? 0, offset = call.offset ?? 0, length = call.length ?? size - offset;
    assertExtent(size, offset, length);
    const total = createFormatLedger(call), captured = call, read = this.read.bind(this);
    const capturedSignal = captured.signal ?? options.signal;
    return Object.freeze({
      size: length,
      ...(identity === undefined ? {} : {
        identity: JSON.stringify([
          identity,
          "xar-apple-v1",
          id,
          extent?.offset ?? null,
          offset,
          length,
          ...(call.attribute === undefined ? [] : [call.attribute]),
        ]),
      }),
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

  /** Select the indexed file body or the named attribute belonging to this entry. */
  #selected(id: number, attribute?: string): { entry: XarEntryType; data?: DataType } {
    assertInteger(id, "XAR entry ID");
    const entry = this.entries[id];
    if (!entry) throw new RangeError("Unknown XAR entry ID.");
    if (attribute !== undefined) {
      if (
        typeof attribute !== "string" || !attribute.length || attribute.includes("\0") ||
        /\p{Surrogate}/u.test(attribute)
      ) {
        throw new TypeError("XAR attribute must be a nonempty Unicode string without NUL.");
      }
      const matches = entry.attributes.filter(({ name }) => name === attribute);
      if (matches.length > 1) throw invalid("Duplicate XAR attribute name.");
      const [match] = matches;
      if (!match) throw new RangeError("XAR attribute was not found.");
      return { entry, data: { extent: match.extent, ...match.checksums } };
    }
    if (entry.type !== "file" && entry.type !== "hardlink") {
      throw unsupported("XAR body reads require a regular file or an archive hardlink.");
    }
    const content = this.#state.data[id];
    return { entry, ...(content ? { data: content } : {}) };
  }

  /**
   * Builds the budget of one call. It charges the call's own limits, the archive's aggregate ledger and a call ledger
   * that is not the open ledger, so one ledger passed twice is charged once.
   */
  #operation(call: XarReadOptionsType, batch?: FormatLedger): XarBudget {
    const { source, options, reserve } = this.#state;
    const local = createFormatLedger(call);
    return new XarBudget(source, call, call.signal ?? options.signal, (kind, count) => {
      local.reserve(kind, count);
      batch?.reserve(kind, count);
      reserve(kind, count);
      if (call.ledger && call.ledger !== options.ledger) call.ledger.reserve(kind, count);
    });
  }
}
