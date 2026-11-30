/** Internal node shapes, limits, errors and the work owner that the UnixFS reader and its nodes share. @module */
import { assertAtMost } from "../../format/budget.ts";
import type { FormatLedger, FormatWorkType } from "../../format/budget.ts";
import type { UnixfsLinkType, UnixfsMetadataType, UnixfsWorkType } from "./types.ts";

/** A directory link with its decoded name bytes. */
export interface LinkType extends UnixfsLinkType {
  readonly size?: number;
  readonly offset?: number;
}
/** A decoded DAG-PB node: its data and its links. */
export interface NodeType {
  readonly cid: string;
  readonly kind: "file" | "directory" | "hamt-directory" | "symlink";
  readonly bytes: Uint8Array;
  readonly data: Uint8Array;
  readonly links: readonly LinkType[];
  readonly size: number;
  readonly metadata: UnixfsMetadataType;
}
/** Limits for one UnixFS reader. Each limit has its own unit. */
export interface PolicyType {
  readonly block: number;
  readonly links: number;
  readonly depth: number;
  readonly name: number;
  readonly index: number;
  readonly nodes: number;
  readonly edges: number;
  readonly steps: number;
  readonly cache: number;
  readonly entries: number;
}
/** Creates the error for malformed UnixFS data; call as `throw invalid("...")`. */
export function invalid(message: string): TypeError {
  return new TypeError(`UnixFS: ${message}`);
}
/** Creates the error for a valid UnixFS profile this reader does not implement; call as `throw unsupported("...")`. */
export function unsupported(message: string): TypeError {
  return new TypeError(`Unsupported UnixFS profile: ${message}`);
}
/** Combines optional signals into one that aborts when any of them aborts. */
export function signals(...values: readonly (AbortSignal | undefined)[]): AbortSignal | undefined {
  const present = [...new Set(values.filter((value): value is AbortSignal => value !== undefined))];
  return present.length > 1 ? AbortSignal.any(present) : present[0];
}

/** A work owner charges all distinct ancestor ledgers once. Failed reservations are never refunded. */
export class Work {
  readonly ledgers: readonly FormatLedger[];
  readonly policy: PolicyType;
  readonly signal: AbortSignal | undefined;
  readonly cache = new Map<string, NodeType>();
  readonly used = {
    sourceBytes: 0,
    requests: 0,
    decodedBytes: 0,
    outputBytes: 0,
    nodes: 0,
    edges: 0,
    links: 0,
    steps: 0,
    indexBytes: 0,
    cacheBytes: 0,
    cacheHits: 0,
    hamtShards: 0,
    nameHashes: 0,
    hashBytes: 0,
    directoryEntries: 0,
  };
  constructor(ledgers: readonly FormatLedger[], policy: PolicyType, signal: AbortSignal | undefined) {
    this.ledgers = [...new Set(ledgers)];
    this.policy = policy;
    this.signal = signal;
  }
  charge(kind: keyof FormatWorkType, count: number): void {
    this.signal?.throwIfAborted();
    for (const ledger of this.ledgers) ledger.reserve(kind, count);
    this.used[kind] += count;
  }
  step(count = 1): void {
    this.signal?.throwIfAborted();
    assertAtMost(count, this.policy.steps - this.used.steps, `UnixFS ${"parser steps"}`);
    this.used.steps += count;
  }
  index(count: number): void {
    assertAtMost(count, this.policy.index - this.used.indexBytes, `UnixFS ${"index bytes"}`);
    this.charge("decodedBytes", count);
    this.used.indexBytes += count;
  }
  edge(): void {
    this.step();
    assertAtMost(1, this.policy.edges - this.used.edges, `UnixFS ${"edges"}`);
    this.used.edges++;
  }
  inspect(): UnixfsWorkType {
    return { ...this.used };
  }
}
