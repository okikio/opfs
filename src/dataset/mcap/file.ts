/** The opened MCAP recording: message pages, payload reads, payload sources and CRC checks. @module */
import { resolveLimit } from "../../integer.ts";
import { assertAtMost, assertInteger } from "../../format/budget.ts";
import type { ByteSource } from "../../source.ts";
import type {
  McapAttachmentType,
  McapCallOptionsType,
  McapChannelType,
  McapFile,
  McapIntegrityType,
  McapMessageType,
  McapPageOptionsType,
  McapPageType,
  McapReadOptionsType,
  McapReadType,
  McapSchemaType,
  McapVerifyOptionsType,
  McapWorkType,
} from "./types.ts";
import { authority, charge, check, fetch, fresh, reserve } from "./work.ts";
import type { AttachmentType, AuthorityType, ColumnsType, SourceStateType, UnitType } from "./work.ts";

/** What `openMcap` hands to the recording after it has indexed every physical record. */
export interface RecordingStateType {
  readonly source: SourceStateType;
  readonly identity: string | undefined;
  readonly stability: ByteSource["stability"];
  /** The open call's budget owners and signal. Every later call charges them as its parents. */
  readonly opening: AuthorityType;
  /** The largest payload interval one call may return. */
  readonly maxRead: number;
  readonly count: number;
  /** Message columns of 256 rows each. Row `id % 256` of column `id / 256` describes message `id`. */
  readonly columns: readonly ColumnsType[];
  readonly chunks: readonly UnitType[];
  readonly attachments: readonly AttachmentType[];
  readonly dataUnit: UnitType;
  readonly summaryUnit: UnitType;
  readonly library: string;
  readonly recordingProfile: string;
  readonly work: McapWorkType;
  readonly integrity: McapIntegrityType;
  readonly opaque: McapFile["opaque"];
  readonly schemas: readonly McapSchemaType[];
  readonly channels: readonly McapChannelType[];
  readonly metadata: McapFile["metadata"];
}

/** The value `openMcap` returns. Methods live on the prototype and state is in private fields. */
export class Recording implements McapFile {
  readonly profile = "mcap0-uncompressed" as const;
  readonly library: string;
  readonly recordingProfile: string;
  readonly messageCount: number;
  readonly chunkCount: number;
  readonly work: McapWorkType;
  readonly integrity: McapIntegrityType;
  readonly diagnostics: readonly string[] = Object.freeze([
    "Optional indexes and statistics are not payload authority and remain unexamined.",
    "Physical CRC checks do not authenticate or decode application payloads.",
  ]);
  readonly opaque: McapFile["opaque"];
  readonly schemas: readonly McapSchemaType[];
  readonly channels: readonly McapChannelType[];
  readonly attachments: readonly McapAttachmentType[];
  readonly metadata: McapFile["metadata"];
  readonly #state: RecordingStateType;

  constructor(state: RecordingStateType) {
    this.#state = state;
    this.library = state.library;
    this.recordingProfile = state.recordingProfile;
    this.messageCount = state.count;
    this.chunkCount = state.chunks.length;
    this.work = state.work;
    this.integrity = state.integrity;
    this.opaque = state.opaque;
    this.schemas = state.schemas;
    this.channels = state.channels;
    this.attachments = Object.freeze(
      state.attachments.map(({ offset: _, unit: __, ...rest }) => Object.freeze(rest)),
    );
    this.metadata = state.metadata;
  }

  messages(call: McapPageOptionsType = {}): McapPageType {
    const auth = authority({ ...call }, this.#state.opening), count = this.#state.count;
    auth.signal?.throwIfAborted();
    let at = call.cursor ?? 0;
    assertInteger(at, "MCAP page cursor");
    if (at > count) throw new RangeError("MCAP page cursor exceeds messages.");
    const take = resolveLimit(call.limit, 256, 4096, "MCAP page results"),
      scan = resolveLimit(call.maxScanned, 8192, 65536, "MCAP page scan");
    if (!take || !scan) throw new RangeError("MCAP page limits must be positive.");
    if (call.channelId !== undefined) {
      assertInteger(call.channelId, "MCAP channel filter");
      if (call.channelId > 65535) throw new RangeError("MCAP channel id exceeds uint16.");
    }
    for (const t of [call.startLogTime, call.endLogTime]) {
      if (t !== undefined && (typeof t !== "bigint" || t < 0n || t > 0xffffffffffffffffn)) {
        throw new RangeError("MCAP time filter must be uint64 bigint.");
      }
    }
    if (
      call.startLogTime !== undefined && call.endLogTime !== undefined && call.endLogTime < call.startLogTime
    ) throw new RangeError("MCAP time interval is reversed.");
    const messages: McapMessageType[] = [];
    let scanned = 0;
    while (at < count && scanned < scan && messages.length < take) {
      auth.signal?.throwIfAborted();
      const d = this.#descriptor(at++);
      scanned++;
      if (
        call.channelId !== undefined && d.channelId !== call.channelId ||
        call.startLogTime !== undefined && d.logTime < call.startLogTime ||
        call.endLogTime !== undefined && d.logTime >= call.endLogTime
      ) continue;
      messages.push(d);
    }
    return Object.freeze({ messages: Object.freeze(messages), scanned, ...(at < count ? { cursor: at } : {}) });
  }

  read(id: number, call: McapReadOptionsType = {}): Promise<McapReadType> {
    return this.#selected(id, { ...call }, false);
  }

  readAttachment(id: number, call: McapReadOptionsType = {}): Promise<McapReadType> {
    return this.#selected(id, { ...call }, true);
  }

  source(id: number, call: McapCallOptionsType = {}): ByteSource {
    return this.#payload(id, call, false);
  }

  attachmentSource(id: number, call: McapCallOptionsType = {}): ByteSource {
    return this.#payload(id, call, true);
  }

  async verify(
    inputCall: McapVerifyOptionsType,
  ): Promise<{ readonly integrity: McapIntegrityType; readonly work: McapWorkType }> {
    const call = { ...inputCall }, state = this.#state;
    const auth = authority({ ...call }, state.opening), work = fresh();
    let unit: UnitType;
    if (call.scope === "summary") unit = state.summaryUnit;
    else if (call.scope === "data") unit = state.dataUnit;
    else if (call.scope === "attachment") unit = this.#attachment(call.id!).unit;
    else if (call.scope === "chunk") {
      assertInteger(call.id!, "MCAP chunk id");
      const found = state.chunks[call.id!];
      if (!found) throw new RangeError("Unknown MCAP chunk id.");
      unit = found;
    } else throw new TypeError("Unknown MCAP verification scope.");
    return { integrity: await check(state.source, auth, work, unit, call.scope, call.id), work: { ...work } };
  }

  /** Builds the public descriptor of message `id` from its column row. */
  #descriptor(id: number): McapMessageType {
    assertInteger(id, "MCAP message id");
    if (id >= this.#state.count) throw new RangeError("Unknown MCAP message id.");
    const col = this.#state.columns[Math.floor(id / 256)]!, i = id % 256, chunk = col.chunk[i]!;
    return Object.freeze({
      id,
      channelId: col.channel[i]!,
      sequence: col.sequence[i]!,
      logTime: col.log[i]!,
      publishTime: col.publish[i]!,
      size: col.size[i]!,
      ...(chunk < 0 ? {} : { chunkId: chunk }),
    });
  }

  /** The source location of message `id`'s payload and its chunk, or -1 outside chunks. */
  #physical(id: number): { offset: number; length: number; chunk: number } {
    this.#descriptor(id);
    const col = this.#state.columns[Math.floor(id / 256)]!, i = id % 256;
    return { offset: col.offset[i]!, length: col.size[i]!, chunk: col.chunk[i]! };
  }

  #attachment(id: number): AttachmentType {
    assertInteger(id, "MCAP attachment id");
    const a = this.#state.attachments[id];
    if (!a) throw new RangeError("Unknown MCAP attachment id.");
    return a;
  }

  #interval(length: number, call: McapReadOptionsType): { offset: number; length: number } {
    const offset = call.offset ?? 0, n = call.length ?? length - offset;
    assertInteger(offset, "MCAP payload offset");
    assertInteger(n, "MCAP payload length");
    if (offset > length || n > length - offset) throw new RangeError("MCAP payload interval exceeds selected record.");
    assertAtMost(n, this.#state.maxRead, "MCAP returned interval");
    return { offset, length: n };
  }

  /** Reads one payload interval. Chunk and attachment reads verify their CRC unit first unless `verify` is false. */
  async #selected(id: number, call: McapReadOptionsType, isAttachment: boolean): Promise<McapReadType> {
    const state = this.#state, source = state.source;
    const auth = authority({ ...call }, state.opening),
      work = fresh(),
      p = isAttachment ? this.#attachment(id) : this.#physical(id),
      length = "size" in p ? p.size : p.length,
      part = this.#interval(length, call);
    const chunk = isAttachment ? -1 : (p as { chunk: number }).chunk;
    const unit = isAttachment ? (p as AttachmentType).unit : chunk < 0 ? state.dataUnit : state.chunks[chunk]!;
    const scope = isAttachment ? "attachment" : chunk < 0 ? "data" : "chunk";
    // An ordinary message does not trigger whole-recording CRC work implicitly.
    const verify = call.verify !== false && (isAttachment || scope === "chunk");
    if (verify && unit.crc) reserve(source, auth, work, unit.offset, unit.length);
    charge(auth, work, "sourceBytes", part.length);
    charge(auth, work, "requests", part.length ? 1 : 0);
    charge(auth, work, "decodedBytes", part.length);
    charge(auth, work, "outputBytes", part.length);
    const status: McapIntegrityType = verify
      ? await check(source, auth, work, unit, scope, isAttachment ? id : scope === "chunk" ? chunk : undefined, true)
      : { scope, status: unit.crc ? "pending" as const : "not-provided" as const };
    const bytes = await fetch(source, auth, work, p.offset + part.offset, part.length, true);
    return { bytes, integrity: status, work: { ...work } };
  }

  /** A borrowed source over one payload. Each read charges this call's owners and the open call's owners. */
  #payload(id: number, call: McapCallOptionsType, isAttachment: boolean): ByteSource {
    const { source, identity, stability, maxRead } = this.#state;
    const auth = authority({ ...call }, this.#state.opening),
      p = isAttachment ? this.#attachment(id) : this.#physical(id),
      length = "size" in p ? p.size : p.length;
    return {
      size: length,
      ...(identity === undefined ? {} : { identity: JSON.stringify(["mcap0", identity, p.offset, length]) }),
      ...(stability === undefined ? {} : { stability }),
      async read(offset, n, readOptions = {}) {
        const child = authority({ ...readOptions }, auth), work = fresh();
        assertInteger(offset, "MCAP source offset");
        assertInteger(n, "MCAP source length");
        if (offset > length || n > length - offset) throw new RangeError("MCAP payload source range exceeds record.");
        assertAtMost(n, maxRead, "MCAP source interval");
        charge(child, work, "outputBytes", n);
        return await fetch(source, child, work, p.offset + offset, n);
      },
    };
  }
}
