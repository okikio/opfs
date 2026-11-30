/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { KafkaSessionOptionsType } from "./session.ts";
import { decodeRecords, type KafkaRecordLimitsType } from "./records.ts";

/** The caller authorizes one topic, partition and broker on an already authenticated exclusive channel. */
export interface KafkaOptionsType extends KafkaSessionOptionsType, KafkaRecordLimitsType {
  /** Topic name. */
  readonly topic: string;
  /** Partition index. */
  readonly partition: number;
  /** ID of the broker that leads the partition. The client sends requests only to this broker. */
  readonly brokerId: number;
}

/** An operation may add cancellation authority; it cannot replace the client's lifetime signal. */
export interface KafkaRequestType {
  /** Cancels the operation. The caller keeps ownership of the signal. */
  readonly signal?: AbortSignal;
}

/** Returned endpoint strings are observations, never permission for this client to open a connection. */
export interface KafkaBrokerType {
  /** Broker ID. */
  readonly id: number;
  /** Broker host name. */
  readonly host: string;
  /** Broker port. */
  readonly port: number;
  /** Rack ID of the broker, or `null`. */
  readonly rack: string | null;
}

/** One native partition observation; replica assignment order and current ISR membership remain separate facts. */
export interface KafkaPartitionType {
  /** Partition index. */
  readonly index: number;
  /** Kafka error code for the partition. `0` is no error. */
  readonly error: number;
  /** Broker ID of the partition leader. */
  readonly leader: number;
  /** Broker IDs of the replicas. */
  readonly replicas: readonly number[];
  /** Broker IDs of the in-sync replicas. */
  readonly isr: readonly number[];
}

/** Metadata4 has no leader epoch. Unknown controller/leader IDs remain -1. */
export interface KafkaMetadataType {
  /** Time that the broker throttled the request, in milliseconds. */
  readonly throttleMs: number;
  /** Cluster ID, or `null`. */
  readonly clusterId: string | null;
  /** Broker ID of the controller. */
  readonly controllerId: number;
  /** Brokers of the cluster. */
  readonly brokers: readonly KafkaBrokerType[];
  /** Topic name. */
  readonly topic: string;
  /** Kafka error code for the topic. `0` is no error. */
  readonly error: number;
  /** True for an internal topic. */
  readonly internal: boolean;
  /** Partitions of the topic. */
  readonly partitions: readonly KafkaPartitionType[];
}

/** An all-ISR acknowledgement is not indefinite retention, exactly-once delivery or replicated durability on one broker. */
export interface KafkaReceiptType {
  /** Topic name. */
  readonly topic: string;
  /** Partition index. */
  readonly partition: number;
  /** Offset of the first record that the broker appended. */
  readonly baseOffset: bigint;
  /** Number of records in the batch. */
  readonly count: number;
  /** Append time from the broker, in Unix milliseconds, or `-1` when the topic uses create time. */
  readonly logAppendTime: bigint;
  /** Time that the broker throttled the request, in milliseconds. */
  readonly throttleMs: number;
}

/** The latest consumer offset is the high watermark, not the unreplicated log end. */
export interface KafkaOffsetType {
  /** Topic name. */
  readonly topic: string;
  /** Partition index. */
  readonly partition: number;
  /** Which offset was asked for. */
  readonly position: "earliest" | "latest";
  /** The offset. */
  readonly offset: bigint;
  /** Timestamp that the broker returned with the offset. */
  readonly timestamp: bigint;
}

/** Pages without batch boundaries retain the cursor. Empty compacted batches can advance it; neither is permanent EOF. */
export interface KafkaPageType extends ReturnType<typeof decodeRecords> {
  /** Topic name. */
  readonly topic: string;
  /** Partition index. */
  readonly partition: number;
  /** High watermark of the partition. */
  readonly highWatermark: bigint;
  /** Last stable offset of the partition. */
  readonly lastStableOffset: bigint;
  /** Time that the broker throttled the request, in milliseconds. */
  readonly throttleMs: number;
  /** Whether the fetch response had a records field. */
  readonly recordsState: "null" | "present";
}
