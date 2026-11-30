/** The opened QCOW2 image: guest segment maps, guest byte reads and a guest byte source. @module */
import { assertInteger, createFormatLedger, FormatBudget, toSafeInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { Ledgers } from "../../format/owners.ts";
import type {
  Qcow2Image,
  Qcow2ReadOptionsType,
  Qcow2ReadType,
  Qcow2SegmentType,
  Qcow2SourceOptionsType,
} from "./types.ts";

/** The L2 and data offset bits of a table entry. */
export const offsetMask = 0x00fffffffffffe00n;
/** The "copied" hint bit of a table entry. */
export const copiedMask = 1n << 63n;

/** What `openQcow2` hands to the image after it has checked the active mapping. */
export interface ImageStateType {
  /** The caller's source, with `read` bound to it. */
  readonly source: ByteSource;
  /** The open signal. Every call also stops when it aborts. */
  readonly signal: AbortSignal | undefined;
  readonly ledgers: Ledgers;
  /** The image's lifetime ledger. */
  readonly local: FormatLedger;
  /** The bound open ledger, when the caller passed one. */
  readonly opening: FormatLedger | undefined;
  readonly version: 2 | 3;
  readonly size: number;
  readonly clusterSize: number;
  readonly headerLength: number;
  /** The active L1 table. */
  readonly l1: DataView;
  /** Each L2 table by its host offset. */
  readonly tables: ReadonlyMap<number, DataView>;
  readonly refcountBlocks: number;
  /** The most segments one selection may map. */
  readonly segments: number;
  readonly work: FormatWorkType;
}

/** The value `openQcow2` returns. Methods live on the prototype and state is in private fields. */
export class Image implements Qcow2Image {
  readonly version: 2 | 3;
  readonly size: number;
  readonly clusterSize: number;
  readonly headerLength: number;
  readonly l2Tables: number;
  readonly refcountBlocks: number;
  readonly validation = "active-mapping-bounds" as const;
  readonly refcountValidation = "not-checked" as const;
  readonly integrity = "none" as const;
  readonly work: FormatWorkType;
  readonly #state: ImageStateType;

  constructor(state: ImageStateType) {
    this.#state = state;
    this.version = state.version;
    this.size = state.size;
    this.clusterSize = state.clusterSize;
    this.headerLength = state.headerLength;
    this.l2Tables = state.tables.size;
    this.refcountBlocks = state.refcountBlocks;
    this.work = state.work;
  }

  map(offset: number, length: number): readonly Qcow2SegmentType[] {
    const { signal, size, clusterSize, l1, tables, segments: most } = this.#state;
    signal?.throwIfAborted();
    assertInteger(offset, "QCOW2 guest offset");
    assertInteger(length, "QCOW2 guest length");
    if (offset > size || length > size - offset) throw new RangeError("QCOW2 selection exceeds guest bytes.");
    const count = length ? Math.ceil(((offset % clusterSize) + length) / clusterSize) : 0;
    if (count > most) throw new FormatError("budget-exceeded", "QCOW2 selected segment limit exceeded.");
    const segments: Qcow2SegmentType[] = [];
    const perL2 = clusterSize / 8;
    for (let at = offset; at < offset + length;) {
      const guestCluster = Math.floor(at / clusterSize), inCluster = at % clusterSize;
      const l2Offset = toSafeInteger(
        l1.getBigUint64(Math.floor(guestCluster / perL2) * 8) & offsetMask,
        `QCOW2 ${"L2 offset"}`,
      );
      const descriptor = l2Offset ? tables.get(l2Offset)!.getBigUint64((guestCluster % perL2) * 8) : 0n;
      const host = toSafeInteger(descriptor & offsetMask, `QCOW2 ${"data offset"}`);
      const amount = Math.min(clusterSize - inCluster, offset + length - at);
      segments.push(Object.freeze({
        offset: at,
        length: amount,
        kind: (descriptor & 1n) !== 0n ? "zero" : host ? "allocated" : "hole",
        copied: (descriptor & copiedMask) !== 0n,
        ...(host ? { sourceOffset: host + inCluster } : {}),
      }));
      at += amount;
    }
    signal?.throwIfAborted();
    return Object.freeze(segments);
  }

  async read(suppliedRead: Qcow2ReadOptionsType = {}): Promise<Qcow2ReadType> {
    const { source, ledgers, local, opening, size } = this.#state;
    const opts = { ...suppliedRead }, extraOwner = ledgers.capture(opts.ledger);
    const signal = combined(this.#state.signal, opts.signal);
    signal?.throwIfAborted();
    const offset = opts.offset ?? 0, length = opts.length ?? size - offset;
    const segments = this.map(offset, length);
    let sourceBytes = 0, requests = 0;
    for (const segment of segments) {
      if (segment.kind === "allocated") {
        sourceBytes += segment.length;
        requests += Math.ceil(segment.length / 65536);
      }
    }
    const target = ledgers.together([local, opening, extraOwner], signal);
    let sourceCredit = sourceBytes, requestCredit = requests;
    const ledger: FormatLedger = {
      reserve(kind, count) {
        if (kind === "sourceBytes" && count <= sourceCredit) sourceCredit -= count;
        else if (kind === "requests" && count <= requestCredit) requestCredit -= count;
        else target.reserve(kind, count);
        signal?.throwIfAborted();
      },
      inspect: () => target.inspect(),
    };
    const work = new FormatBudget(source, { ...opts, ledger }, signal);
    if (sourceBytes > work.limits.maxSourceBytes || requests > work.limits.maxRequests) {
      throw new FormatError("budget-exceeded", "QCOW2 selected physical work exceeds policy.");
    }
    work.decoded(length);
    work.output(length);
    target.reserve("sourceBytes", sourceBytes);
    target.reserve("requests", requests);
    signal?.throwIfAborted();
    const bytes = new Uint8Array(length);
    for (const segment of segments) {
      if (segment.kind === "allocated") {
        for (let at = 0; at < segment.length;) {
          const amount = Math.min(65536, segment.length - at);
          bytes.set(await work.read(segment.sourceOffset! + at, amount), segment.offset - offset + at);
          at += amount;
        }
      }
    }
    signal?.throwIfAborted();
    return { bytes, integrity: "none", work: work.inspect() };
  }

  source(suppliedSource: Qcow2SourceOptionsType = {}): ByteSource {
    const { source: { identity, stability }, ledgers, opening, version, size, clusterSize } = this.#state;
    const opts = { ...suppliedSource }, extraOwner = ledgers.capture(opts.ledger);
    const signal = combined(this.#state.signal, opts.signal);
    signal?.throwIfAborted();
    const ledger = ledgers.together(
      [createFormatLedger(opts), extraOwner === opening ? undefined : extraOwner],
      signal,
    );
    const derived = identity === undefined
      ? undefined
      : JSON.stringify(["opfs/qcow2", identity, version, size, clusterSize]);
    const read = this.read.bind(this);
    return Object.freeze({
      size,
      ...(derived === undefined || derived.length > 8192 ? {} : { identity: derived }),
      ...(stability === undefined ? {} : { stability }),
      async read(offset: number, length: number, extra: { signal?: AbortSignal } = {}): Promise<Uint8Array> {
        const active = combined(signal, extra.signal);
        return (await read({ ...opts, ledger, offset, length, ...(active === undefined ? {} : { signal: active }) }))
          .bytes;
      },
    });
  }
}

/** Combines two optional signals into one that aborts when either aborts. */
function combined(left: AbortSignal | undefined, right: AbortSignal | undefined): AbortSignal | undefined {
  return left && right ? AbortSignal.any([left, right]) : left ?? right;
}
