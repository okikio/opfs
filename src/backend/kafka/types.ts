/** The data and contract types of `client.ts`, which re-exports the public ones. @module */
import type { KafkaSessionOptionsType } from "./session.ts";
import { decodeRecords, type KafkaRecordLimitsType } from "./records.ts";

/** The caller authorizes one topic, partition and broker on an already authenticated exclusive channel. */
export interface KafkaOptionsType extends KafkaSessionOptionsType, KafkaRecordLimitsType {
  readonly topic: string;
  readonly partition: number;
  readonly brokerId: number;
}

/** An operation may add cancellation authority; it cannot replace the client's lifetime signal. */
export interface KafkaRequestType {
  readonly signal?: AbortSignal;
}

/** Returned endpoint strings are observations, never permission for this client to open a connection. */
export interface KafkaBrokerType {
  readonly id: number;
  readonly host: string;
  readonly port: number;
  readonly rack: string | null;
}

/** One native partition observation; replica assignment order and current ISR membership remain separate facts. */
export interface KafkaPartitionType {
  readonly index: number;
  readonly error: number;
  readonly leader: number;
  readonly replicas: readonly number[];
  readonly isr: readonly number[];
}

/** Metadata4 has no leader epoch. Unknown controller/leader IDs remain -1. */
export interface KafkaMetadataType {
  readonly throttleMs: number;
  readonly clusterId: string | null;
  readonly controllerId: number;
  readonly brokers: readonly KafkaBrokerType[];
  readonly topic: string;
  readonly error: number;
  readonly internal: boolean;
  readonly partitions: readonly KafkaPartitionType[];
}

/** An all-ISR acknowledgement is not indefinite retention, exactly-once delivery or replicated durability on one broker. */
export interface KafkaReceiptType {
  readonly topic: string;
  readonly partition: number;
  readonly baseOffset: bigint;
  readonly count: number;
  readonly logAppendTime: bigint;
  readonly throttleMs: number;
}

/** The latest consumer offset is the high watermark, not the unreplicated log end. */
export interface KafkaOffsetType {
  readonly topic: string;
  readonly partition: number;
  readonly position: "earliest" | "latest";
  readonly offset: bigint;
  readonly timestamp: bigint;
}

/** Pages without batch boundaries retain the cursor. Empty compacted batches can advance it; neither is permanent EOF. */
export interface KafkaPageType extends ReturnType<typeof decodeRecords> {
  readonly topic: string;
  readonly partition: number;
  readonly highWatermark: bigint;
  readonly lastStableOffset: bigint;
  readonly throttleMs: number;
  readonly recordsState: "null" | "present";
}
