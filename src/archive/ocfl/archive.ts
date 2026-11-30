/** The opened OCFL object: version entries, content reads and sources, and digest verification. @module */
import { assertAtMost, assertInteger, createFormatLedger, FormatBudget } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, invalid } from "../../format/error.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type {
  OcflArchive,
  OcflCoverageType,
  OcflEntryType,
  OcflFileType,
  OcflOpenOptionsType,
  OcflSelectOptionsType,
  OcflVerificationType,
  OcflVerifyOptionsType,
} from "./types.ts";
import type { OcflInventoryType } from "./schema.ts";
import { bytesOf } from "./work.ts";

/** What `openOcfl` hands to the archive after it has checked the inventory. */
export interface ArchiveStateType {
  readonly inventory: OcflInventoryType;
  readonly files: readonly OcflFileType[];
  readonly coverage: OcflCoverageType;
  /** Logical state of each version: logical path to entry. */
  readonly states: ReadonlyMap<string, ReadonlyMap<string, OcflEntryType>>;
  /** Each supplied file's source, with `read` bound to the caller's source. */
  readonly sources: ReadonlyMap<string, ByteSource>;
  readonly provenance: ReadonlyMap<string, OcflFileType>;
  /** The archive's lifetime ledger. It also charges the open call's ledger. */
  readonly ledger: FormatLedger;
  /** The open options, for the open ledger and signal that every call inherits. */
  readonly options: OcflOpenOptionsType;
  /** The largest read request. */
  readonly chunk: number;
  /** The exact root `inventory.json` bytes. */
  readonly raw: Uint8Array;
  /** The sidecar digest, when a matching sidecar was supplied. */
  readonly expected: string | undefined;
}

/** The content source, its entry and its provenance, chosen for one call. */
interface ChosenType {
  entry: OcflEntryType;
  source: ByteSource;
  file: OcflFileType;
}

/** The value `openOcfl` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements OcflArchive {
  readonly inventory: OcflInventoryType;
  readonly files: readonly OcflFileType[];
  readonly coverage: OcflCoverageType;
  readonly work: FormatWorkType;
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    this.#state = state;
    this.inventory = state.inventory;
    this.files = state.files;
    this.coverage = state.coverage;
    this.work = state.ledger.inspect();
  }

  entries(version: string): readonly OcflEntryType[] {
    const state = this.#state.states.get(version);
    if (!state) throw new RangeError("Unknown OCFL version.");
    return Object.freeze([...state.values()]);
  }

  source(version: string, path: string, call: OcflSelectOptionsType = {}): ByteSource {
    const chosen = this.#selection(version, path, call.contentPath);
    const captured = this.#operation({ ...call }), chunk = this.#state.chunk;
    return Object.freeze({
      size: chosen.source.size,
      ...(chosen.source.identity === undefined ? {} : { identity: chosen.source.identity }),
      ...(chosen.source.stability === undefined ? {} : { stability: chosen.source.stability }),
      async read(offset: number, length: number, readOptions: { signal?: AbortSignal } = {}) {
        const signal = captured.signal && readOptions.signal
          ? AbortSignal.any([captured.signal, readOptions.signal])
          : readOptions.signal ?? captured.signal;
        return (await bytesOf(
          chosen.source,
          offset,
          length,
          { ...captured, ...(signal ? { signal } : {}) },
          chunk,
          false,
        )).bytes;
      },
    });
  }

  async read(
    version: string,
    path: string,
    call: OcflSelectOptionsType = {},
  ): Promise<{ readonly bytes: Uint8Array; readonly work: FormatWorkType; readonly integrity: "none" }> {
    const chosen = this.#selection(version, path, call.contentPath);
    const result = await bytesOf(
      chosen.source,
      0,
      chosen.source.size,
      this.#operation(call),
      this.#state.chunk,
      false,
    );
    return { ...result, integrity: "none" as const };
  }

  async verifyContent(version: string, path: string, call: OcflVerifyOptionsType): Promise<OcflVerificationType> {
    call = { ...call };
    const chosen = this.#selection(version, path, call.contentPath);
    verifyLimit(chosen.source.size, call);
    const resolved = this.#operation(call);
    const result = await bytesOf(chosen.source, 0, chosen.source.size, resolved, this.#state.chunk, true);
    await this.#verify(result.bytes, chosen.entry.digest, { ...call, ...resolved });
    return {
      scope: "selected-content",
      algorithm: this.inventory.digestAlgorithm,
      digest: chosen.entry.digest,
      path: chosen.file.path,
      file: chosen.file,
      version,
      logicalPath: path,
      work: result.work,
    };
  }

  async verifyInventory(call: OcflVerifyOptionsType): Promise<OcflVerificationType> {
    const { raw, expected, provenance } = this.#state;
    call = { ...call };
    if (!expected) throw invalid("OCFL root inventory has no admitted matching sidecar.");
    verifyLimit(raw.length, call);
    const resolved = this.#operation(call);
    resolved.signal?.throwIfAborted();
    const work = new FormatBudget(
      {
        size: 0,
        async read() {
          return new Uint8Array();
        },
      },
      resolved,
      resolved.signal,
    );
    work.decoded(raw.length);
    await this.#verify(raw, expected, { ...call, ...resolved });
    return {
      scope: "inventory-digest",
      algorithm: this.inventory.digestAlgorithm,
      digest: expected,
      path: "inventory.json",
      file: provenance.get("inventory.json")!,
      work: work.inspect(),
    };
  }

  /** Chooses the physical copy of a logical file. A file with more than one copy needs `contentPath`. */
  #selection(version: string, path: string, selected?: string): ChosenType {
    const { states, sources, provenance } = this.#state;
    const state = states.get(version);
    if (!state) throw new RangeError("Unknown OCFL version.");
    const entry = state.get(path);
    if (!entry) throw new RangeError("Unknown OCFL logical file.");
    if (selected === undefined && entry.copies.length !== 1) {
      throw new TypeError("OCFL contentPath is required for multiple physical copies.");
    }
    const chosen = selected ?? entry.copies[0]!.path;
    if (!entry.copies.some((copy) => copy.path === chosen)) {
      throw new RangeError("Selected OCFL copy does not belong to logical file digest.");
    }
    const source = sources.get(chosen);
    const file = provenance.get(chosen);
    if (!source || !file) throw invalid("Selected OCFL content source is missing.");
    return { entry, source, file };
  }

  /**
   * Builds the options of one call. Its ledger charges the call's own limits, the archive's lifetime ledger and a
   * call ledger that is not the open ledger, so one ledger passed twice is charged once.
   */
  #operation(call: OcflSelectOptionsType): OcflSelectOptionsType {
    const { ledger, options } = this.#state;
    const local = createFormatLedger(call);
    const extra = call.ledger;
    return {
      ...call,
      ledger: {
        reserve(kind, count) {
          local.reserve(kind, count);
          ledger.reserve(kind, count);
          if (extra && extra !== options.ledger) extra.reserve(kind, count);
        },
        inspect: () => local.inspect(),
      },
      ...(call.signal ? { signal: call.signal } : options.signal ? { signal: options.signal } : {}),
    };
  }

  /** Digests exact bytes with the inventory's algorithm and fails on a different digest. */
  async #verify(bytes: Uint8Array, checksum: string, call: OcflVerifyOptionsType): Promise<void> {
    const result = await call.subtle.digest(
      this.inventory.digestAlgorithm === "sha256" ? "SHA-256" : "SHA-512",
      bytes.buffer as ArrayBuffer,
    );
    call.signal?.throwIfAborted();
    const actual = Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (actual !== checksum) {
      throw new FormatError("checksum-mismatch", "OCFL digest does not match exact selected bytes.");
    }
  }
}

/** Whole-buffer verification reads the complete file, so its size is bounded by `maxVerifyBytes` (16 MiB at most). */
function verifyLimit(length: number, call: OcflVerifyOptionsType): void {
  const maximum = call.maxVerifyBytes ?? 1024 * 1024;
  assertInteger(maximum, "maxVerifyBytes");
  if (maximum > 16 * 1024 * 1024) throw new RangeError("OCFL whole-buffer verification hard ceiling is 16 MiB.");
  assertAtMost(length, maximum, "OCFL whole-buffer verifier bytes");
}
