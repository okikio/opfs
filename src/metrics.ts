import type { MetricsModeType, SupportModeType } from "./schema/types.ts";
import { MetricsModeSchema } from "./schema/mod.ts";

/** Storage operations tracked by the low-cost metrics book. */
export type MetricOperationType =
  | "stat"
  | "read"
  | "read-stream"
  | "write"
  | "copy"
  | "move"
  | "remove"
  | "list"
  | "walk"
  | "writable"
  | "sync";

/**
 * Counters for one operation family, such as `read` or `copy`.
 *
 * `native` and `emulated` show how often the facade used the backend's own route or composed one from simpler calls.
 * The duration fields stay 0 unless the filesystem was created with `metrics: "timing"`.
 */
export interface MetricEntryType {
  /** Completed and failed attempts. */
  readonly count: number;
  /** Attempts that threw before successful completion. */
  readonly failures: number;
  /** Bytes observed by this layer for the operation family. */
  readonly bytes: number;
  /** Calls that used an immediate backend-native route. */
  readonly native: number;
  /** Calls composed from weaker primitives by the facade. */
  readonly emulated: number;
  /** Calls whose adapter reported a partitioned physical layout. */
  readonly partitioned: number;
  /** Total measured wall-clock duration when timing metrics are enabled. */
  readonly durationMs: number;
  /** Longest measured call when timing metrics are enabled. */
  readonly maxDurationMs: number;
}

/**
 * A snapshot of the facade's metrics, from {@link FileSystem.getMetrics}. The snapshot does not change later;
 * call `getMetrics()` again for new values. With `metrics: "none"`, the counters stay empty.
 *
 * @example Count reads.
 * ```ts
 * import { createFileSystem } from "@okikio/opfs";
 * import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";
 *
 * await using files = createFileSystem(createMemoryAdapter(), { disposeAdapter: true });
 * await files.writeFile("/a.txt", "abc");
 * await files.readFile("/a.txt");
 * console.log(files.getMetrics().operations.read?.count); // 1
 * ```
 */
export interface MetricsType {
  /** Configured instrumentation cost. */
  readonly mode: MetricsModeType;
  /** Wall-clock epoch when this metrics book was created. */
  readonly startedAt: number;
  /** Bytes currently being materialized by facade-owned stream fallbacks. */
  readonly bufferedBytes: number;
  /** Largest simultaneous facade-owned materialization observed so far. */
  readonly peakBufferedBytes: number;
  /** Per-operation counters. Missing keys have never been observed. */
  readonly operations: Readonly<Partial<Record<MetricOperationType, MetricEntryType>>>;
}

/** Physical backend counters reported by a configured driver when available. */
export interface DriverMetricsType {
  /** Concrete provider or operating-system requests observed by the driver. */
  readonly requests?: number;
  /** Additional provider requests made after retryable failures. */
  readonly retries?: number;
  /** Terminal backend operations or requests that failed. */
  readonly failures?: number;
  /** Provider responses received when the backend has a request/response protocol. */
  readonly responses?: number;
  /** Logical payload bytes accepted from or returned to the adapter when measured. */
  readonly logicalBytes?: number;
  /** Physical bytes transferred to or from the backend when measurable. */
  readonly physicalBytes?: number;
  /** Physical partitions, blocks, chunks, or multipart parts processed. */
  readonly parts?: number;
  /** Highest simultaneous backend work count observed. */
  readonly peakActive?: number;
  /** Total measured backend wall-clock duration. */
  readonly durationMs?: number;
  /** Time spent releasing failed multipart/partition state when measured. */
  readonly cleanupDurationMs?: number;
}

/** Mutable form retained privately so snapshots cannot mutate live counters. */
interface MutableMetricType {
  /** Completed attempts, including failures. */
  count: number;
  /** Attempts that reached a terminal failure. */
  failures: number;
  /** Logical bytes attributed to this operation at this layer. */
  bytes: number;
  /** Attempts routed through a backend-native operation. */
  native: number;
  /** Attempts routed through a portable facade fallback. */
  emulated: number;
  /** Attempts whose logical value used a partitioned physical representation. */
  partitioned: number;
  /** Accumulated measured duration when timing mode is enabled. */
  durationMs: number;
  /** Longest measured attempt when timing mode is enabled. */
  maxDurationMs: number;
}

/**
 * What a layer reports when one attempt ends: the route it took, the bytes it saw, the start time from
 * `Metrics.start()` and whether it failed. A `started` of 0 means timing was off, so no duration is added.
 */
export interface MetricRecordType {
  /** Native, emulated, or partitioned route used by the operation. */
  readonly support?: SupportModeType;
  /** Bytes observed by this layer. */
  readonly bytes?: number;
  /** Start timestamp from {@link Metrics.start}; zero means timing was disabled. */
  readonly started?: number;
  /** Whether the attempt failed. */
  readonly failed?: boolean;
}

/**
 * Low-allocation metrics collector used by the filesystem and protocol clients.
 *
 * `basic` mode only increments numbers and does not call the monotonic clock.
 * `timing` adds one `performance.now()` read at start and one at completion.
 * `none` makes every hot-path method return immediately. This lets the benchmark
 * matrix measure instrumentation overhead explicitly rather than hiding it.
 */
export class Metrics {
  /** Selected collection cost. */
  readonly mode: MetricsModeType;
  /** Creation wall-clock time retained in snapshots. */
  readonly #startedAt = Date.now();
  /** Mutable counters keyed by operation. */
  readonly #operations = new Map<MetricOperationType, MutableMetricType>();
  /** Current materialized byte count. */
  #bufferedBytes = 0;
  /** Maximum materialized byte count observed. */
  #peakBufferedBytes = 0;

  /** Validates and stores the requested metrics mode. */
  constructor(mode: MetricsModeType = "basic") {
    this.mode = MetricsModeSchema.parse(mode);
  }

  /** Returns a monotonic start timestamp only when timing is enabled. */
  start(): number {
    return this.mode === "timing" ? performance.now() : 0;
  }

  /** Adds or removes bytes from facade-owned temporary materialization. */
  buffer(delta: number): void {
    if (this.mode === "none" || delta === 0) return;
    this.#bufferedBytes = Math.max(0, this.#bufferedBytes + delta);
    this.#peakBufferedBytes = Math.max(this.#peakBufferedBytes, this.#bufferedBytes);
  }

  /** Records one operation without allocating a public snapshot. */
  record(operation: MetricOperationType, record: MetricRecordType = {}): void {
    if (this.mode === "none") return;
    let entry = this.#operations.get(operation);
    if (entry === undefined) {
      entry = {
        count: 0,
        failures: 0,
        bytes: 0,
        native: 0,
        emulated: 0,
        partitioned: 0,
        durationMs: 0,
        maxDurationMs: 0,
      };
      this.#operations.set(operation, entry);
    }

    entry.count += 1;
    if (record.failed) entry.failures += 1;
    if (record.bytes !== undefined) entry.bytes += record.bytes;
    if (record.support === "native") entry.native += 1;
    if (record.support === "emulated") entry.emulated += 1;
    if (record.support === "partitioned") entry.partitioned += 1;

    if (this.mode === "timing" && record.started !== undefined && record.started !== 0) {
      const duration = Math.max(0, performance.now() - record.started);
      entry.durationMs += duration;
      entry.maxDurationMs = Math.max(entry.maxDurationMs, duration);
    }
  }

  /** Returns a detached immutable view suitable for diagnostics or JSON output. */
  snapshot(): MetricsType {
    const operations: Partial<Record<MetricOperationType, MetricEntryType>> = {};
    for (const [name, entry] of this.#operations) operations[name] = { ...entry };
    return {
      mode: this.mode,
      startedAt: this.#startedAt,
      bufferedBytes: this.#bufferedBytes,
      peakBufferedBytes: this.#peakBufferedBytes,
      operations,
    };
  }
}
