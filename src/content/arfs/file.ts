/** One selected public ArFS file revision and the reads of the data transaction you bind to it. @module */
import type { ByteSource } from "../../source.ts";
import type { FormatLedger } from "../../format/budget.ts";
import type {
  ArfsCallOptionsType,
  ArfsDataInputType,
  ArfsFile,
  ArfsReadOptionsType,
  ArfsReadType,
  ArfsTagType,
} from "./types.ts";
import { invalid } from "../../format/error.ts";
import { txid } from "./check.ts";
import { authority, capture, collect, combined } from "./work.ts";
import type { StableSourceType } from "./work.ts";

/** The checked fields of one file revision, as `openArfs` builds them. */
export type FileFieldsType = Omit<ArfsFile, "read" | "source">;

/** What a file entry keeps besides its public fields. */
interface FileStateType {
  /** The open call's ledgers. Every read also charges them. */
  readonly lifetime: readonly FormatLedger[];
  /** The open signal. Every read also stops when it aborts. */
  readonly signal: AbortSignal | undefined;
}

/** The file entities that `openArfs` returns. Methods live on the prototype and state is in private fields. */
export class FileEntry implements ArfsFile {
  readonly kind = "file" as const;
  readonly id: string;
  readonly driveId: string;
  readonly transactionId: string;
  readonly owner: string;
  readonly name: string;
  readonly isHidden: boolean;
  readonly unixTime: number;
  readonly tags: readonly ArfsTagType[];
  readonly metadataJson: string;
  readonly metadataSource: ArfsFile["metadataSource"];
  declare readonly parentId?: string;
  readonly size: number;
  readonly dataTxId: string;
  readonly dataContentType: string;
  readonly lastModifiedDate: number;
  declare readonly pinnedDataOwner?: string;
  readonly #state: FileStateType;

  constructor(fields: FileFieldsType, state: FileStateType) {
    this.id = fields.id;
    this.driveId = fields.driveId;
    this.transactionId = fields.transactionId;
    this.owner = fields.owner;
    this.name = fields.name;
    this.isHidden = fields.isHidden;
    this.unixTime = fields.unixTime;
    this.tags = fields.tags;
    this.metadataJson = fields.metadataJson;
    this.metadataSource = fields.metadataSource;
    if (fields.parentId !== undefined) {
      Object.defineProperty(this, "parentId", { value: fields.parentId, enumerable: true });
    }
    this.size = fields.size;
    this.dataTxId = fields.dataTxId;
    this.dataContentType = fields.dataContentType;
    this.lastModifiedDate = fields.lastModifiedDate;
    if (fields.pinnedDataOwner !== undefined) {
      Object.defineProperty(this, "pinnedDataOwner", { value: fields.pinnedDataOwner, enumerable: true });
    }
    this.#state = state;
  }

  async read(data: ArfsDataInputType, call: ArfsReadOptionsType = {}): Promise<ArfsReadType> {
    call = { ...call };
    const source = this.#bind(data), { lifetime, signal } = this.#state;
    const offset = call.offset ?? 0, length = call.length ?? source.size - offset;
    return await collect(source, offset, length, authority(call, lifetime), combined([signal, call.signal]), false);
  }

  source(data: ArfsDataInputType, call: ArfsCallOptionsType = {}): ByteSource {
    call = { ...call };
    const source = this.#bind(data);
    const ledgers = authority(call, this.#state.lifetime), signal = combined([this.#state.signal, call.signal]);
    signal?.throwIfAborted();
    return Object.freeze({
      size: source.size,
      identity: JSON.stringify([this.transactionId, this.dataTxId, source.identity, source.size]),
      stability: source.stability,
      async read(offset: number, length: number, next: { readonly signal?: AbortSignal } = {}): Promise<Uint8Array> {
        const parents = authority({}, ledgers);
        return (await collect(source, offset, length, parents, combined([signal, next.signal]), false)).bytes;
      },
    });
  }

  /** File data admission does not acquire bytes and cannot infer provenance from an ID. */
  #bind(data: ArfsDataInputType): StableSourceType {
    this.#state.signal?.throwIfAborted();
    if (txid(data.transactionId) !== this.dataTxId) {
      throw invalid("Explicit data transaction ID differs from selected metadata.");
    }
    const source = capture(data.source);
    if (source.size !== this.size) throw invalid("Explicit data size differs from selected metadata.");
    return source;
  }
}
