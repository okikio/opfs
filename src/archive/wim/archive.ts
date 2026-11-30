/** The opened WIM archive: resource reads, raw sources and image views. @module */
import { assertAtMost, assertInteger, createFormatLedger } from "../../format/budget.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { assertExtent } from "../../source.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import { hex } from "../../bytes.ts";
import type {
  WimArchive,
  WimImageOptionsType,
  WimImageType,
  WimImageView,
  WimOpenOptionsType,
  WimReadOptionsType,
  WimReadType,
  WimResourceType,
} from "./types.ts";
import { WimBudget } from "./budget.ts";
import { decodeRange } from "./chunks.ts";
import { indexImage } from "./image.ts";
import { scoped, View } from "./view.ts";
import { signals } from "./parse.ts";
import type { PolicyType } from "./parse.ts";

/** Everything `openWim` learned from the header, the resource table and the XML image list. */
export interface ArchiveStateType {
  /** The caller's source with `read` bound to it, so a read through the archive keeps its receiver. */
  readonly source: ByteSource;
  readonly options: WimOpenOptionsType;
  /** Charges the open ledger and the caller's archive ledger. */
  readonly reserve: (kind: keyof FormatWorkType, count: number) => void;
  readonly digest: SubtleCrypto["digest"] | undefined;
  readonly policy: PolicyType;
  readonly profile: WimArchive["profile"];
  readonly resources: readonly WimResourceType[];
  readonly images: readonly WimImageType[];
  /** SHA-1 of each data resource to its ID; image dentries refer to file data by hash. */
  readonly hashes: ReadonlyMap<string, number>;
  readonly integrity: WimArchive["integrityTable"];
  readonly work: FormatWorkType;
}

/** The value `openWim` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements WimArchive {
  readonly format = "wim";
  readonly profile: WimArchive["profile"];
  readonly resources: readonly WimResourceType[];
  readonly images: readonly WimImageType[];
  readonly integrityTable: WimArchive["integrityTable"];
  readonly provenance: WimArchive["provenance"];
  readonly work: FormatWorkType;
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    const { identity, stability } = state.source;
    this.#state = state;
    this.profile = state.profile;
    this.resources = Object.freeze(state.resources);
    this.images = Object.freeze(state.images);
    this.integrityTable = state.integrity;
    this.provenance = Object.freeze({
      ...(identity === undefined ? {} : { identity }),
      stability: stability ?? "unverified",
    });
    this.work = state.work;
  }

  read(id: number, call: WimReadOptionsType = {}): Promise<WimReadType> {
    return this.#read(id, call, false);
  }

  source(id: number, call: Omit<WimReadOptionsType, "verify"> = {}): ByteSource {
    call = { ...call };
    const { identity, stability } = this.#state.source, parent = this.#state.options;
    const item = this.#resource(id), offset = call.offset ?? 0, length = call.length ?? item.size - offset;
    assertExtent(item.size, offset, length);
    const captured = call, signal = signals(parent.signal, call.signal), local = createFormatLedger(call);
    signal?.throwIfAborted();
    const read = this.#read.bind(this);
    return Object.freeze({
      size: length,
      ...(identity === undefined ? {} : {
        identity: JSON.stringify([identity, "wim-resource-1.13", item.compression, id, item.offset, offset, length]),
      }),
      ...(stability === undefined ? {} : { stability }),
      async read(at: number, count: number, option: { signal?: AbortSignal } = {}) {
        assertExtent(length, at, count);
        const combined = signal && option.signal ? AbortSignal.any([signal, option.signal]) : option.signal ?? signal;
        return (await read(id, {
          ...captured,
          offset: offset + at,
          length: count,
          verify: false,
          ledger: {
            reserve(kind, value) {
              local.reserve(kind, value);
              if (captured.ledger && captured.ledger !== parent.ledger) captured.ledger.reserve(kind, value);
            },
            inspect: () => local.inspect(),
          },
          ...(combined ? { signal: combined } : {}),
        }, false)).bytes;
      },
    });
  }

  async image(index: number, call: WimImageOptionsType = {}): Promise<WimImageView> {
    call = { ...call };
    assertInteger(index, "WIM image index");
    const image = this.images[index - 1];
    if (!image) throw new RangeError("Unknown WIM image index.");
    const limits = {
      metadata: call.maxMetadataBytes ?? 8388608,
      entries: call.maxEntries ?? 10000,
      depth: call.maxDepth ?? 32,
      streams: call.maxStreams ?? 32,
      security: call.maxSecurity ?? 4096,
      name: call.maxNameBytes ?? 4096,
      path: call.maxPathLength ?? 4096,
      index: call.maxIndexBytes ?? 4194304,
    };
    for (const [name, value] of Object.entries(limits)) assertInteger(value, name);
    if (limits.metadata > 16777216 || limits.depth > 64) {
      throw new RangeError("WIM image implementation ceiling exceeded.");
    }
    const metadata = this.#resource(image.metadata);
    assertAtMost(metadata.size, limits.metadata, "WIM image metadata bytes");
    const { options, source, hashes, resources } = this.#state;
    const view = {
      archive: this,
      image,
      call,
      signal: signals(options.signal, call.signal),
      ledger: createFormatLedger(call),
      parent: options.ledger,
      identity: source.identity,
      stability: source.stability,
    };
    const result = await this.#read(image.metadata, scoped({ ...call, verify: call.verify !== false }, view), true);
    const entries = indexImage(result.bytes, limits, hashes, resources);
    return Object.freeze(new View({ ...view, entries, result }));
  }

  #resource(id: number): WimResourceType {
    assertInteger(id, "WIM resource ID");
    const value = this.resources[id];
    if (!value) throw new RangeError("Unknown WIM resource ID.");
    return value;
  }

  /** Budget for one call: charges the call's ledger, the open ledger and the caller's archive ledger. */
  #operation(call: FormatLimitsType & { readonly signal?: AbortSignal }): WimBudget {
    const { source, options, reserve } = this.#state, local = createFormatLedger(call);
    return new WimBudget(source, call, signals(options.signal, call.signal), (kind, count) => {
      local.reserve(kind, count);
      reserve(kind, count);
      if (call.ledger && call.ledger !== options.ledger) call.ledger.reserve(kind, count);
    });
  }

  /**
   * Reads a resource range. `internal` reads are the image metadata: they return the whole resource and charge no
   * output, because the caller gets entries, not bytes.
   */
  async #read(id: number, call: WimReadOptionsType, internal: boolean): Promise<WimReadType> {
    call = { ...call };
    const { options, policy, digest } = this.#state;
    const item = this.#resource(id), offset = call.offset ?? 0, length = call.length ?? item.size - offset;
    assertExtent(item.size, offset, length);
    const signal = signals(options.signal, call.signal);
    signal?.throwIfAborted();
    const verify = call.verify !== false;
    if (verify) {
      if (!digest) throw unsupported("WIM SHA1 verification requires caller-supplied SubtleCrypto.");
      assertAtMost(item.size, policy.verify, "WIM verification bytes");
    }
    // A buffered preview remains finite even when a caller raises generic work limits.
    assertAtMost(verify ? item.size : length, 16777216, "WIM buffered read bytes");
    const work = this.#operation(call);
    work.work.output(internal ? 0 : length);
    let bytes: Uint8Array, xpressSteps = 0, lzxSteps = 0, lzxBlocks = 0;
    if (item.compression === "stored") {
      work.work.decoded((verify ? item.size : length) + (verify ? item.size : 0));
      bytes = await work.collect(item.offset + (verify ? 0 : offset), verify ? item.size : length);
    } else {
      if (verify) work.work.decoded(item.size);
      const result = await decodeRange(item, verify ? 0 : offset, verify ? item.size : length, work, signal, policy);
      ({ bytes, xpressSteps, lzxSteps, lzxBlocks } = result);
    }
    if (verify) {
      const actual = new Uint8Array(await digest!("SHA-1", new Uint8Array(bytes).buffer));
      signal?.throwIfAborted();
      if (hex(actual) !== item.sha1) throw new FormatError("checksum-mismatch", "WIM resource SHA1 mismatch.");
    }
    signal?.throwIfAborted();
    return {
      bytes: internal ? bytes : verify ? bytes.slice(offset, offset + length) : bytes,
      integrity: verify ? "resource-sha1-verified" : "pending",
      work: work.work.inspect(),
      xpressSteps,
      lzxSteps,
      lzxBlocks,
    };
  }
}
