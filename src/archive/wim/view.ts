/** The view of one opened WIM image, which reads its files through the archive. @module */
import { assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { unsupported } from "../../format/error.ts";
import type { WimArchive, WimEntryType, WimImageType, WimImageView, WimReadOptionsType, WimReadType } from "./types.ts";
import { signals } from "./parse.ts";

/** What a {@link View} needs from its archive and its `image()` call. */
export interface ViewStateType extends ScopeType {
  readonly archive: WimArchive;
  readonly image: WimImageType;
  readonly entries: readonly WimEntryType[];
  readonly result: WimReadType;
  readonly identity: string | undefined;
  readonly stability: ByteSource["stability"];
}

/** A frozen view of one image; file reads go through the archive's public `read` and `source`. */
export class View implements WimImageView {
  readonly image: WimImageType;
  readonly entries: readonly WimEntryType[];
  readonly metadataIntegrity: "resource-sha1-verified" | "pending";
  readonly xpressSteps: number;
  readonly lzxSteps: number;
  readonly lzxBlocks: number;
  readonly work: WimReadType["work"];
  readonly #state: ViewStateType;

  constructor(state: ViewStateType) {
    this.#state = state;
    this.image = state.image;
    this.entries = Object.freeze(state.entries);
    this.metadataIntegrity = state.result.integrity === "resource-sha1-verified" ? "resource-sha1-verified" : "pending";
    this.xpressSteps = state.result.xpressSteps;
    this.lzxSteps = state.result.lzxSteps;
    this.lzxBlocks = state.result.lzxBlocks;
    this.work = state.result.work;
  }

  async read(id: number, call: WimReadOptionsType = {}): Promise<WimReadType> {
    const entry = this.#selected(id);
    return entry.resource === undefined
      ? this.#empty(this.#with(call))
      : await this.#state.archive.read(entry.resource, this.#with(call));
  }

  source(id: number, call: Omit<WimReadOptionsType, "verify"> = {}): ByteSource {
    const entry = this.#selected(id);
    if (entry.resource !== undefined) return this.#state.archive.source(entry.resource, this.#with(call));
    call = { ...call };
    this.#empty(this.#with(call));
    const { identity, stability, signal: parent, image } = this.#state, empty = this.#empty.bind(this);
    return Object.freeze({
      size: 0,
      ...(identity === undefined ? {} : { identity: JSON.stringify([identity, "wim-empty-stream", image.index, id]) }),
      ...(stability === undefined ? {} : { stability }),
      async read(offset: number, length: number, next: { signal?: AbortSignal } = {}) {
        const captured = signals(parent, call.signal);
        const signal = captured && next.signal ? AbortSignal.any([captured, next.signal]) : next.signal ?? captured;
        return empty({ offset, length, ...(signal ? { signal } : {}) }).bytes;
      },
    });
  }

  #with(next: WimReadOptionsType): WimReadOptionsType {
    return scoped(next, this.#state);
  }

  /** Returns entry `id` if it is an ordinary file without extra streams; reparse points are never followed. */
  #selected(id: number): WimEntryType {
    assertInteger(id, "WIM dentry ID");
    const entry = this.entries[id];
    if (!entry) throw new RangeError("Unknown WIM dentry ID.");
    if (entry.type !== "file" || entry.streams.length) {
      throw unsupported(
        "Only ordinary WIM files without extra streams support file reads; reparse points are never followed.",
      );
    }
    return entry;
  }

  /** Empty hashes denote absent streams, not a verified SHA1(empty) resource. */
  #empty(call: WimReadOptionsType): WimReadType {
    createFormatLedger(call);
    assertExtent(0, call.offset ?? 0, call.length ?? 0);
    signals(this.#state.signal, call.signal)?.throwIfAborted();
    return {
      bytes: new Uint8Array(),
      integrity: "not-provided",
      xpressSteps: 0,
      lzxSteps: 0,
      lzxBlocks: 0,
      work: { sourceBytes: 0, requests: 0, decodedBytes: 0, outputBytes: 0 },
    };
  }
}

/** The ledger and signal that cover every read through one image view. */
export interface ScopeType {
  readonly call: WimReadOptionsType;
  readonly signal: AbortSignal | undefined;
  readonly ledger: FormatLedger;
  readonly parent: FormatLedger | undefined;
}

/**
 * Adds an image view's ledger and signal to a read's options.
 *
 * A file read charges its own ledger, the view ledger, the `image()` ledger, and the archive ledger (the archive
 * charges that one itself). A ledger that appears twice in that chain is charged once.
 */
export function scoped(next: WimReadOptionsType, scope: ScopeType): WimReadOptionsType {
  const { call, parent, ledger } = scope, signal = signals(scope.signal, next.signal);
  return {
    ...next,
    ledger: {
      reserve(kind, count) {
        ledger.reserve(kind, count);
        if (call.ledger && call.ledger !== parent) call.ledger.reserve(kind, count);
        if (next.ledger && next.ledger !== call.ledger && next.ledger !== parent) next.ledger.reserve(kind, count);
      },
      inspect: () => ledger.inspect(),
    },
    ...(signal ? { signal } : {}),
  };
}
