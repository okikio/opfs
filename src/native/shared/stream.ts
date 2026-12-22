/** Owns sequential shared-memory request spans and the lifetime of their dedicated Worker. @module */
import { type DedicatedWorkerType, requestWorker } from "../../worker/request.ts";
import { createSharedArena, sharedBuffer, type SharedLaneType } from "./arena.ts";

export type SharedStreamScopeType = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;

export interface SharedStreamLaneType extends SharedLaneType {
  readonly input: number;
  readonly output: number;
  readonly inputCapacity: number;
  readonly outputCapacity: number;
  readonly state: number;
  readonly receipt: number;
}

interface StreamSpanType {
  readonly length: number;
  readonly capacity: number;
  readonly final: boolean;
  readonly grant?: number;
}

interface JobType<Lane> extends StreamSpanType {
  readonly kind: string;
  readonly index: number;
  readonly lane?: Lane;
  readonly command?: number;
}

interface ReplyType {
  readonly index: number;
  readonly status?: number;
}

/** Allocate the fixed host spans before starting the Worker. */
export function createStreamLane(
  arena: ReturnType<typeof createSharedArena>,
  input: number,
  output: number,
  receiptBytes: number,
): SharedStreamLaneType {
  return {
    ...arena.lane(),
    input: arena.allocate(input, 16),
    output: arena.allocate(output, 16),
    inputCapacity: input,
    outputCapacity: output,
    state: arena.allocate(8, 4),
    receipt: receiptBytes ? arena.allocate(receiptBytes, 4) : 0,
  };
}

/** A reply publishes exactly one status and receipt. The caller waits before reusing the input span. */
export function serveSharedStream<Lane extends SharedStreamLaneType>(
  scope: SharedStreamScopeType,
  kind: string,
  open: (lane: Lane) => {
    step(span: StreamSpanType): number;
    control?(command: number, length: number): number;
    close(): void;
  },
): () => void {
  let active: { lane: Lane; stream: ReturnType<typeof open> } | undefined;
  let next = 0;
  function stop(): void {
    scope.removeEventListener("message", receive);
    const current = active;
    active = undefined;
    current?.stream.close();
  }
  function receive({ data }: MessageEvent<JobType<Lane>>): void {
    if (data?.kind !== kind) return;
    try {
      if (data.index !== next || Boolean(data.lane) !== (next === 0)) {
        throw new TypeError("The shared stream Worker received a job out of sequence.");
      }
      if (data.lane) active = { lane: data.lane, stream: open(data.lane) };
      const { lane, stream } = active!;
      const { length, capacity, final, command } = data;
      const state = new Int32Array(sharedBuffer(lane.memory), lane.state, 2);
      if (
        typeof final !== "boolean" || !Number.isInteger(length) || !Number.isInteger(capacity) ||
        length < 0 || length > lane.inputCapacity || capacity < 0 || capacity > lane.outputCapacity ||
        (command !== undefined &&
          (!stream.control || !Number.isInteger(command) || command < 0 || capacity !== 0 || final ||
            data.grant !== undefined)) ||
        Atomics.exchange(state, 0, 0) !== 1 || Atomics.load(state, 1) !== 0
      ) throw new TypeError("The shared stream Worker received an invalid input span.");
      const status = command === undefined ? stream.step(data) : stream.control!(command, length);
      next++;
      if (status < 0 || status === 2) stop();
      // Release output and receipt writes before giving the host access.
      Atomics.store(state, 0, status);
      Atomics.store(state, 1, 1);
      scope.postMessage({ index: data.index, status } satisfies ReplyType);
    } catch {
      try {
        stop();
      } finally {
        scope.postMessage({ index: data.index } satisfies ReplyType);
      }
    }
  }
  scope.addEventListener("message", receive);
  return stop;
}

/** One stream owns its arena until retirement. Interrupted allocators can never reenter future streams. */
export function openSharedStream<Lane extends SharedStreamLaneType, Result>(
  kind: string,
  label: string,
  createWorker: () => DedicatedWorkerType,
  timeout: number,
  createLane: () => Lane,
  receiptBytes: number,
  read: (
    status: number,
    receipt: Uint8Array,
    // A caller may defer copying until publication while it still owns
    // the completed span, before its next request or retirement.
    copy: (written: number) => Uint8Array<ArrayBuffer>,
    length: number,
    capacity: number,
    final: boolean,
  ) => Result,
) {
  const lifetime = new AbortController();
  let session: { lane: Lane; worker: DedicatedWorkerType } | undefined;
  let next = 0;
  let opening: (() => Lane) | undefined = createLane;
  let retirement: Promise<void> | undefined;
  let busy = false;

  /** The input range belongs to this request until the Worker releases its reply. */
  async function request<Reply>(
    bytes: Uint8Array,
    capacity: number,
    final: boolean,
    grant: number | undefined,
    command: number | undefined,
    receive: (status: number, lane: Lane) => Reply,
  ): Promise<Reply> {
    lifetime.signal.throwIfAborted();
    if (busy) throw new TypeError(`The ${label} Worker already has a pending request.`);
    busy = true;
    try {
      if (!session) {
        const lane = opening!();
        opening = undefined;
        session = { lane, worker: createWorker() };
        lifetime.signal.throwIfAborted();
      }
      const { worker, lane } = session;
      if (bytes.length > lane.inputCapacity || capacity > lane.outputCapacity) {
        throw new RangeError(`A ${label} step exceeds its allocated spans.`);
      }
      const index = next++;
      const buffer = sharedBuffer(lane.memory);
      const state = new Int32Array(buffer, lane.state, 2);
      new Uint8Array(buffer, lane.input, bytes.length).set(bytes);
      Atomics.store(state, 1, 0);
      Atomics.store(state, 0, 1);
      const job: JobType<Lane> = {
        kind,
        index,
        length: bytes.length,
        capacity,
        final,
        ...(grant === undefined ? {} : { grant }),
        ...(command === undefined ? {} : { command }),
        ...(index === 0 ? { lane } : {}),
      };
      return await requestWorker(worker, job, label, lifetime.signal, timeout, (data: ReplyType) => {
        if (
          data?.index !== index || typeof data.status !== "number" ||
          Atomics.load(state, 1) !== 1 || Atomics.load(state, 0) !== data.status
        ) throw new TypeError(`Invalid ${label} Worker reply.`);
        return receive(data.status, lane);
      });
    } finally {
      busy = false;
    }
  }

  return {
    step(bytes: Uint8Array, capacity: number, final: boolean, grant?: number): Promise<Result> {
      const length = bytes.length;
      return request(bytes, capacity, final, grant, undefined, (status, lane) => {
        // Rust can grow memory during a step. Reacquire it before reading the receipt and copying the output.
        const buffer = sharedBuffer(lane.memory);
        const receipt = new Uint8Array(buffer, lane.receipt, receiptBytes);
        return read(
          status,
          receipt,
          (written) => new Uint8Array(sharedBuffer(lane.memory), lane.output, written).slice(),
          length,
          capacity,
          final,
        );
      });
    },
    /** Send control bytes through the sequenced input span without exposing a data receipt. */
    control(command: number, bytes: Uint8Array): Promise<number> {
      return request(bytes, 0, false, undefined, command, (status) => status);
    },
    close(reason?: unknown): Promise<void> {
      lifetime.abort(reason);
      opening = undefined;
      return retirement ??= Promise.resolve().then(async () => {
        // A factory may synchronously abort before returning the Worker.
        const active = session;
        session = undefined;
        await active?.worker.terminate();
      });
    },
  };
}
