/** The opened BagIt bag: file reads and sources, and manifest digest verification. @module */
import { assertAtMost, assertInteger, createChildLedger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import { FormatError, unsupported } from "../../format/error.ts";
import type { FormatLimitsType, FormatWorkType } from "../../format/budget.ts";
import type {
  BagitArchive,
  BagitCoverageType,
  BagitFetchType,
  BagitFieldType,
  BagitFileType,
  BagitManifestType,
  BagitReadOptionsType,
  BagitReadType,
  BagitVerificationType,
  BagitVerifyOptionsType,
} from "./types.ts";
import { bytesOf } from "./work.ts";

/** What `openBagit` hands to the bag after it has parsed every tag file. */
export interface ArchiveStateType {
  readonly files: readonly BagitFileType[];
  readonly manifests: readonly BagitManifestType[];
  readonly info: readonly BagitFieldType[];
  readonly fetch: readonly BagitFetchType[];
  readonly coverage: BagitCoverageType;
  readonly work: FormatWorkType;
  /** Each supplied file's source, with `read` bound to the caller's source. */
  readonly sources: ReadonlyMap<string, ByteSource>;
  /** The largest read request. */
  readonly chunk: number;
}

/** The value `openBagit` returns. Methods live on the prototype and state is in private fields. */
export class Archive implements BagitArchive {
  readonly version = "1.0" as const;
  readonly encoding = "UTF-8" as const;
  readonly files: readonly BagitFileType[];
  readonly manifests: readonly BagitManifestType[];
  readonly info: readonly BagitFieldType[];
  readonly fetch: readonly BagitFetchType[];
  readonly coverage: BagitCoverageType;
  readonly work: FormatWorkType;
  readonly #state: ArchiveStateType;

  constructor(state: ArchiveStateType) {
    this.#state = state;
    this.files = state.files;
    this.manifests = state.manifests;
    this.info = state.info;
    this.fetch = state.fetch;
    this.coverage = state.coverage;
    this.work = state.work;
  }

  async read(path: string, readOptions: BagitReadOptionsType = {}): Promise<BagitReadType> {
    const source = this.#at(path);
    const offset = readOptions.offset ?? 0;
    const result = await bytesOf(
      source,
      offset,
      readOptions.length ?? source.size - offset,
      readOptions,
      this.#state.chunk,
      false,
    );
    return { ...result, integrity: "none" };
  }

  source(path: string, readOptions: FormatLimitsType & { readonly signal?: AbortSignal } = {}): ByteSource {
    const source = this.#at(path), chunk = this.#state.chunk;
    const budgetOptions = { ...readOptions };
    const ledger = createChildLedger(budgetOptions);
    return Object.freeze({
      size: source.size,
      ...(source.identity === undefined ? {} : { identity: source.identity }),
      ...(source.stability === undefined ? {} : { stability: source.stability }),
      async read(offset: number, length: number, request: { readonly signal?: AbortSignal } = {}) {
        const signal = request.signal && budgetOptions.signal
          ? AbortSignal.any([request.signal, budgetOptions.signal])
          : request.signal ?? budgetOptions.signal;
        const result = await bytesOf(
          source,
          offset,
          length,
          { ...budgetOptions, ledger, ...(signal === undefined ? {} : { signal }) },
          chunk,
          false,
        );
        return result.bytes;
      },
    });
  }

  async verify(
    manifestId: number,
    path: string,
    verifyOptions: BagitVerifyOptionsType,
  ): Promise<BagitVerificationType> {
    assertInteger(manifestId, "Manifest ordinal");
    const manifest = this.manifests[manifestId];
    if (!manifest) throw new RangeError("BagIt manifest ordinal does not exist.");
    const row = manifest.rows.find((row) => row.path === path);
    if (!row) throw new RangeError("Selected file is not listed in the selected manifest.");
    if (manifest.algorithm !== "sha256" && manifest.algorithm !== "sha512") {
      throw unsupported("Verification supports SHA256/SHA512 only; other algorithms are inert metadata.");
    }
    const source = this.#at(path);
    const maximum = verifyOptions.maxVerifyBytes ?? 1024 * 1024;
    assertInteger(maximum, "maxVerifyBytes");
    if (maximum > 16 * 1024 * 1024) throw new RangeError("Whole-file verification ceiling cannot exceed 16 MiB.");
    assertAtMost(source.size, maximum, "BagIt whole-file verification");
    const result = await bytesOf(source, 0, source.size, verifyOptions, this.#state.chunk, true);
    const algorithm = manifest.algorithm === "sha256" ? "SHA-256" : "SHA-512";
    const digest = new Uint8Array(await verifyOptions.subtle.digest(algorithm, result.bytes.buffer as ArrayBuffer));
    verifyOptions.signal?.throwIfAborted();
    const checksum = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    if (checksum !== row.checksum) {
      throw new FormatError("checksum-mismatch", "Selected BagIt file checksum does not match its manifest row.");
    }
    return {
      scope: "selected-file",
      integrity: "manifest-digest",
      manifest: manifest.path,
      file: this.files.find((file) => file.path === path)!,
      algorithm,
      checksum,
      work: result.work,
    };
  }

  /** The supplied source of `path`. A path that the caller did not supply fails. */
  #at(path: string): ByteSource {
    const source = this.#state.sources.get(path);
    if (!source) throw new RangeError("BagIt file is absent from the supplied inventory.");
    return source;
  }
}
