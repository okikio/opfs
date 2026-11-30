import { z } from "zod";

import type { AdapterLimitsType } from "../schema/mod.ts";
import type { RevisionType } from "./file/mod.ts";
import {
  defineDriver,
  type DefineDriverOptionsType,
  type Driver,
  DriverPlanInputSchema,
  type DriverPlanInputType,
  DriverPlanSchema,
  type DriverPlanType,
} from "./definition.ts";

/**
 * Native behavior exposed by an object-storage backend.
 *
 * These flags preserve object-store truth. A backend may stream writes, support
 * provider-side copy, or retain metadata without ever pretending it can update a
 * file in place like a host filesystem.
 */
export const ObjectDriverCapabilitiesSchema: z.ZodType<ObjectDriverCapabilitiesType, ObjectDriverCapabilitiesType> = z
  .object({
    rangeRead: z.boolean(),
    streamRead: z.boolean(),
    streamWrite: z.boolean(),
    copy: z.boolean(),
    conditionalWrite: z.boolean(),
    multipart: z.boolean(),
    metadata: z.boolean(),
    versions: z.boolean(),
  }).strict();

/** A validated native object-driver capability description. */
export type ObjectDriverCapabilitiesType = import("../schema/types.ts").ObjectDriverCapabilitiesType;

export type { RevisionType } from "./file/mod.ts";

/** Portable object metadata returned by {@link ObjectBackend.head}. */
export interface ObjectStatType {
  /** Object length in bytes. */
  readonly size: number;
  /** Last-modified Unix epoch milliseconds when the provider reports one. */
  readonly lastModified?: number;
  /** Media type retained by the provider when known. */
  readonly mediaType?: string;
  /** Entity tag; provider generations must not be stored here. */
  readonly etag?: string;
  /** Native conditional revision when ETag write conditions do not express it. */
  readonly revision?: RevisionType;
  /** Provider version identifier when versioning is enabled. */
  readonly version?: string;
  /** Provider metadata retained with the object when available. */
  readonly metadata?: Readonly<Record<string, string>>;
}

/**
 * Acknowledgement of this write or copy, distinct from a later current stat.
 *
 * Revision fields come from this operation's completely validated success
 * response. Another writer may replace that revision immediately afterwards.
 * A lost/truncated acknowledgement rejects as an unknown publication outcome;
 * a subsequent HEAD cannot attribute the operation's commit.
 */
export interface ObjectReceiptType extends ObjectStatType {
  /** Request identity returned with this operation's acknowledgement. */
  readonly requestId?: string;
}

/**
 * One object from a prefix listing: its key and the same metadata as a `head` call. Keys are provider keys, not
 * virtual paths; the object adapter translates them.
 */
export interface ObjectEntryType extends ObjectStatType {
  /** Provider object key. */
  readonly key: string;
}

/**
 * One page of a prefix listing. Pass `cursor` back in {@link ObjectListOptionsType.cursor} to get the next page;
 * no `cursor` means the last page. `prefixes` holds the grouped "folders" when you asked for a `delimiter`.
 */
export interface ObjectListType {
  /** Objects returned in this page. */
  readonly objects: readonly ObjectEntryType[];
  /** Prefix markers returned when the provider groups results hierarchically. */
  readonly prefixes: readonly string[];
  /** Opaque continuation token for the next page. */
  readonly cursor?: string;
}

/**
 * Options for one object `get`. `at` and `length` ask for a byte range. `revision` pins the read to one exact
 * version; a backend that cannot pin that kind of revision must refuse before it sends a request, so a read never
 * returns a newer version by mistake.
 */
export interface ObjectGetOptionsType {
  /** Binds reads to the specified provider revision. Unsupported kinds must reject before I/O. */
  readonly revision?: RevisionType;
  /** Zero-based byte offset. */
  readonly at?: number;
  /** Maximum bytes to return. */
  readonly length?: number;
  /** Stops provider work before the response body completes. */
  readonly signal?: AbortSignal;
}

/**
 * Options for one object `put`. `ifMatch` and `ifNoneMatch` are the HTTP ETag conditions; `ifNoneMatch: "*"`
 * creates the object only if it does not exist. `revision` is the provider's native version condition, kept apart
 * from the ETag fields. `size` gives the length of a stream to a provider that needs it, for
 * example to plan a multipart upload.
 */
export interface ObjectPutOptionsType {
  /** Native destination revision condition, distinct from the ETag-only ifMatch field. */
  readonly revision?: RevisionType;
  /** Media type retained with the object when the provider supports it. */
  readonly mediaType?: string;
  /** Provider metadata stored with the object when supported. */
  readonly metadata?: Readonly<Record<string, string>>;
  /** Conditional write precondition on the current object revision. */
  readonly ifMatch?: string;
  /** Conditional create/write precondition that rejects matching objects. */
  readonly ifNoneMatch?: string;
  /** Caller-known size for streamed uploads when the provider benefits from it. */
  readonly size?: number;
  /** Stops provider work before the upload commits. */
  readonly signal?: AbortSignal;
}

/**
 * Options for one copy inside the provider. The destination conditions (`revision`, `ifMatch`,
 * `ifNoneMatch`) and the source conditions (`sourceRevision`, `sourceIfMatch` and the others) are separate, so a
 * copy can refuse both a changed source and an existing destination.
 */
export interface ObjectCopyOptionsType {
  /** Native destination revision condition. */
  readonly revision?: RevisionType;
  /** Native source revision condition. */
  readonly sourceRevision?: RevisionType;
  /** Conditional precondition on the destination object. */
  readonly ifMatch?: string;
  /** Destination precondition that rejects matching objects. */
  readonly ifNoneMatch?: string;
  /** Conditional precondition on the source object revision. */
  readonly sourceIfMatch?: string;
  /** Source precondition that rejects matching source revisions. */
  readonly sourceIfNoneMatch?: string;
  /** Source precondition based on modification time. */
  readonly sourceIfModifiedSince?: Date;
  /** Source precondition that requires an older or equal modification time. */
  readonly sourceIfUnmodifiedSince?: Date;
  /** Stops provider work before the server-side copy completes. */
  readonly signal?: AbortSignal;
}

/** Delete admission that can prevent removal of a concurrent replacement. */
export interface ObjectDeleteOptionsType {
  /** Removes only a matching native revision. */
  readonly revision?: RevisionType;
  /** Stops provider work. */
  readonly signal?: AbortSignal;
}

/**
 * Options for one page of a prefix listing. `limit` is a request, not a promise: the provider may return fewer
 * objects. With a `delimiter`, keys below the next delimiter are grouped into
 * {@link ObjectListType.prefixes}.
 */
export interface ObjectListOptionsType {
  /** Prefix to enumerate. */
  readonly prefix: string;
  /** Delimiter used to request hierarchical grouping from the provider. */
  readonly delimiter?: string;
  /** Maximum results requested for this page. */
  readonly limit?: number;
  /** Opaque continuation token from a previous page. */
  readonly cursor?: string;
  /** Stops provider work before the page completes. */
  readonly signal?: AbortSignal;
}

/**
 * Provider/client object mechanics before driver metadata is attached.
 *
 * This is the honest native object contract. It works for S3, Azure Blob, and
 * similar stores before any OPFS translation or filesystem-shaped fallback is
 * applied.
 */
export interface ObjectBackend {
  /** Pure concrete input-route admission; called after adapter key translation. */
  admit?(input: DriverPlanInputType): DriverPlanType;
  /** Name of the backend, for inspection and messages. */
  readonly name: string;
  /** Stable service/account/bucket namespace, excluding credentials. Required for automatic replay identity. */
  readonly identity?: string;
  /** Operations that the backend supports. */
  readonly capabilities: {
    readonly rangeRead: boolean;
    readonly streamRead: boolean;
    readonly streamWrite: boolean;
    readonly copy: boolean;
    readonly conditionalWrite: boolean;
    readonly multipart?: boolean;
    readonly metadata?: boolean;
    readonly versions?: boolean;
  };
  /** Limits of the backend. Absent means no known limit. */
  readonly limits?: AdapterLimitsType;
  /** Reads an object's metadata, or returns `null` when the object does not exist. */
  head(key: string, options?: { readonly signal?: AbortSignal }): Promise<ObjectStatType | null>;
  /** Downloads an object, or a range of it, as a stream. */
  get(key: string, options?: ObjectGetOptionsType): Promise<ReadableStream<Uint8Array>>;
  /** Writes an object and returns the store's receipt. */
  put(
    key: string,
    body: Uint8Array | ReadableStream<Uint8Array>,
    options?: ObjectPutOptionsType,
  ): Promise<ObjectReceiptType>;
  /** Deletes an object. */
  delete(key: string, options?: ObjectDeleteOptionsType): Promise<void>;
  /** Lists one page of objects. */
  list(options: ObjectListOptionsType): Promise<ObjectListType>;
  /** Copies an object inside the store. Leave it out when the store has no native copy. */
  copy?(source: string, destination: string, options?: ObjectCopyOptionsType): Promise<ObjectReceiptType>;
  /** Releases what the backend holds. Called when the owning driver closes. */
  dispose?(): void | Promise<void>;
}

/**
 * Independently useful object-storage driver.
 *
 * The driver keeps object semantics visible even when an adapter later projects
 * those objects into a hierarchical filesystem view.
 */
export interface ObjectDriver<Backend extends ObjectBackend = ObjectBackend>
  extends Driver<Backend>, Omit<ObjectBackend, "limits"> {
  /** Always `"object"`. It marks an object driver. */
  readonly kind: "object";
  /** Native object-store behaviors the backend can expose directly. */
  readonly capabilities: ObjectDriverCapabilitiesType;
  /** Adapter-oriented numeric limit summary retained for the object translation layer. */
  readonly portableLimits?: AdapterLimitsType;
}

/**
 * Options for `defineObjectDriver`: the name, ownership, limits and requirements every driver reports, plus an
 * optional `plan` that replaces the default size check. The default plan refuses a size over the `file-bytes` limit.
 * With `disposeBackend`, closing the driver also closes the backend you passed in.
 */
export interface DefineObjectDriverOptionsType extends Omit<DefineDriverOptionsType, "kind" | "plan" | "dispose"> {
  /** Optional backend-native planner override. */
  readonly plan?: (input: DriverPlanInputType) => DriverPlanType;
  /** Transfers backend disposal ownership from the caller to the driver. */
  readonly disposeBackend?: boolean;
}

/** Creates the default object-driver preflight result from known provider limits. */
function createObjectPlan(base: Driver, input: DriverPlanInputType): DriverPlanType {
  const request = DriverPlanInputSchema.parse(input);
  const maxFile = base.limits.find((limit) => limit.code === "file-bytes" && limit.value !== undefined);
  if (request.size !== undefined && maxFile?.value !== undefined && request.size > maxFile.value) {
    return DriverPlanSchema.parse({
      operation: request.operation,
      supported: false,
      support: "unsupported",
      problems: [{
        code: "object-too-large",
        layer: "driver",
        severity: "error",
        message: `Requested size ${request.size} exceeds the configured object limit ${maxFile.value}.`,
        limit: maxFile,
      }],
      actions: [{ kind: "reduce-input" }, { kind: "select-driver" }],
    });
  }
  return DriverPlanSchema.parse({
    operation: request.operation,
    supported: true,
    support: "native",
    problems: [],
    actions: [],
  });
}

/**
 * Attaches capability, requirement, limit, and optimization metadata to an
 * object backend without changing the provider's object semantics.
 *
 * @example Wrap an S3-like client contract before creating an object adapter.
 * ```ts
 * import { defineObjectDriver } from "@okikio/opfs/driver/object";
 *
 * const driver = defineObjectDriver(backend, {
 *   name: "custom-s3",
 *   limits: [],
 * });
 * ```
 */
export function defineObjectDriver<Backend extends ObjectBackend>(
  backend: Backend,
  options: DefineObjectDriverOptionsType,
): ObjectDriver<Backend> {
  options = { ...options }; // Callbacks and policy flags belong to this configured instance.
  const capabilities = ObjectDriverCapabilitiesSchema.parse({
    rangeRead: backend.capabilities.rangeRead,
    streamRead: backend.capabilities.streamRead,
    streamWrite: backend.capabilities.streamWrite,
    copy: backend.capabilities.copy,
    conditionalWrite: backend.capabilities.conditionalWrite,
    multipart: backend.capabilities.multipart ?? false,
    metadata: backend.capabilities.metadata ?? true,
    versions: backend.capabilities.versions ?? false,
  });

  const base: Driver<Backend> = defineDriver<Backend>({
    ...options,
    // The client stays reachable for provider operations that have no file meaning.
    backend,
    name: options.name || backend.name,
    kind: "object",
    provides: options.provides ?? [
      "stat",
      "read",
      "write",
      "remove",
      "list",
      ...(backend.capabilities.rangeRead ? ["range-read"] : []),
      ...(backend.capabilities.streamRead ? ["stream-read"] : []),
      ...(backend.capabilities.streamWrite ? ["stream-write"] : []),
      ...(backend.copy === undefined ? [] : ["copy"]),
    ],
    ownership: options.ownership ??
      (backend.dispose === undefined ? "none" : options.disposeBackend ? "owned" : "borrowed"),
    plan: (input) => {
      const logical = options.plan === undefined ? createObjectPlan(base, input) : options.plan(input);
      const physical = backend.admit?.(input);
      if (physical === undefined) return logical;
      return DriverPlanSchema.parse({
        operation: logical.operation,
        supported: logical.supported && physical.supported,
        support: logical.supported && physical.supported ? logical.support : "unsupported",
        problems: [...logical.problems, ...physical.problems],
        actions: [...logical.actions, ...physical.actions],
      });
    },
    ...(options.disposeBackend && backend.dispose !== undefined ? { dispose: () => backend.dispose!() } : {}),
  });

  return {
    ...base,
    kind: "object",
    capabilities,
    ...(backend.identity === undefined ? {} : { identity: backend.identity }),
    ...(backend.limits === undefined ? {} : { portableLimits: structuredClone(backend.limits) }),
    head: (key, requestOptions) => backend.head(key, requestOptions),
    get: (key, requestOptions) => backend.get(key, requestOptions),
    put: (key, body, requestOptions) => backend.put(key, body, requestOptions),
    delete: (key, requestOptions) => backend.delete(key, requestOptions),
    list: (requestOptions) => backend.list(requestOptions),
    ...(backend.copy === undefined ? {} : {
      copy: (source: string, destination: string, requestOptions?: ObjectCopyOptionsType) =>
        backend.copy!(source, destination, requestOptions),
    }),
    ...(options.disposeBackend && backend.dispose !== undefined ? { dispose: () => backend.dispose!() } : {}),
  };
}
