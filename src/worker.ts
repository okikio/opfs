/** Opt-in browser sessions over a dedicated MessagePort. @module */
import { FileSystemError, toFileSystemError } from "./error.ts";
import type { StatType } from "./filesystem/types.ts";
import { normalizePath } from "./path.ts";
import { maxBytes, maxPending, type OperationType, ReplySchema, type ReplyValueType } from "./worker/protocol.ts";

export { serveOpfsPort, serveOpfsWorker, type ServeOpfsWorkerOptionsType } from "./worker/server.ts";

/** Verifies the mount already chosen by the host of a transferred port. */
export interface ConnectOpfsPortOptionsType {
  /** Expected host path. The handshake rejects a server mounted elsewhere. */
  readonly mount: string;
  /** Time to wait for one reply before retiring the session. Defaults to 30 seconds. */
  readonly replyTimeoutMs?: number;
}

/** One owned connection and an optional source of worker startup errors. */
export interface OpfsWorkerEndpointType {
  /** Transfers ownership of the connected port to the returned session. */
  readonly port: MessagePort;
  /** Optional worker event source for detecting startup and message failures. */
  readonly errors?: Pick<EventTarget, "addEventListener" | "removeEventListener">;
}

/** Browser constructor options, including options exposed only by SharedWorker. */
export interface OpfsSharedWorkerOptionsType extends WorkerOptions {
  /** Pass through the browser request to keep the worker alive briefly after its last document detaches. */
  readonly extendedLifetime?: boolean;
  /** Pass through the browser cookie policy when it supports this option. */
  readonly sameSiteCookies?: "all" | "none";
}

/** Selects a SharedWorker instance and verifies its mount. */
export interface ConnectOpfsWorkerOptionsType extends ConnectOpfsPortOptionsType {
  /** Application-owned script URL for the native or supplied worker constructor. */
  readonly url: string | URL;
  /** Names the browser worker instance when no name is set in workerOptions. */
  readonly name?: string;
  /** SharedWorker options. Defaults to module. A name here takes precedence over name above. */
  readonly workerOptions?: OpfsSharedWorkerOptionsType;
  /** Supplies a session port from an application-selected worker or ponyfill. */
  readonly createWorker?: (url: string | URL, options: OpfsSharedWorkerOptionsType) => OpfsWorkerEndpointType;
}

/** One tab's buffered operations. Each session owns its port and has an independent close. */
export interface OpfsWorkerSessionType extends AsyncDisposable {
  /** The mount confirmed by the host during the handshake. */
  readonly mount: string;
  /** Returns a snapshot of a file of at most 8 MiB. */
  readFile(path: string): Promise<Uint8Array>;
  /** Replaces a file with at most 8 MiB of data without transferring caller-owned bytes. */
  writeFile(path: string, data: string | Uint8Array, options?: { readonly parents?: boolean }): Promise<void>;
  /** Returns metadata for a file or directory relative to the mount. */
  stat(path: string): Promise<StatType>;
  /** Cancels this session's pending operations and waits for the worker to drain them. */
  close(): Promise<void>;
}

type CallType = OperationType extends infer Type ? Type extends OperationType ? Omit<Type, "id"> : never : never;

/** Validates settings before the worker is constructed or a port changes hands. */
function settings(options: ConnectOpfsPortOptionsType): { mount: string; replyTimeoutMs: number } {
  const mount = normalizePath(options.mount);
  const replyTimeoutMs = options.replyTimeoutMs ?? 30_000;
  if (!Number.isSafeInteger(replyTimeoutMs) || replyTimeoutMs < 1 || replyTimeoutMs > 2_147_483_647) {
    throw new RangeError("replyTimeoutMs must be between 1 and 2,147,483,647 milliseconds.");
  }
  return { mount, replyTimeoutMs };
}

/** Opens a native or application-supplied SharedWorker connection. */
export async function connectOpfsWorker(options: ConnectOpfsWorkerOptionsType): Promise<OpfsWorkerSessionType> {
  const connection = settings(options);
  const workerOptions: OpfsSharedWorkerOptionsType = {
    type: "module",
    ...(options.name === undefined ? {} : { name: options.name }),
    ...options.workerOptions,
  };
  let endpoint: OpfsWorkerEndpointType;
  try {
    if (options.createWorker) {
      endpoint = options.createWorker(options.url, workerOptions);
    } else {
      if (typeof SharedWorker !== "function") {
        throw new FileSystemError(
          "not-supported",
          "connect",
          connection.mount,
          "SharedWorker is unavailable in this realm.",
        );
      }
      const worker = new SharedWorker(options.url, workerOptions);
      endpoint = { port: worker.port, errors: worker };
    }
  } catch (error) {
    throw toFileSystemError(error, "connect", connection.mount);
  }
  return await connectPort(endpoint, connection);
}

/**
 * Gives the session ownership of the port after validating the options.
 * The application admits the peer before handing off the other endpoint.
 */
export async function connectOpfsPort(
  port: MessagePort,
  options: ConnectOpfsPortOptionsType,
): Promise<OpfsWorkerSessionType> {
  return await connectPort({ port }, settings(options));
}

/** Starts the same session for native, ponyfilled, and transferred ports. */
async function connectPort(
  { port, errors }: OpfsWorkerEndpointType,
  { mount, replyTimeoutMs }: ReturnType<typeof settings>,
): Promise<OpfsWorkerSessionType> {
  const page = globalThis.window;
  const pending = new Map<number, {
    readonly completion: PromiseWithResolvers<ReplyValueType>;
    readonly timer: ReturnType<typeof setTimeout>;
  }>();
  let next = 0;
  // Only this connection owns its lease timer and pending replies. Closing it leaves other ports live.
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let closing: Promise<void> | undefined;

  /** Local retirement is idempotent, including on worker failure or timeout. */
  function retire(error: FileSystemError): void {
    if (closed) return;
    closed = true;
    clearInterval(heartbeatTimer);
    errors?.removeEventListener("error", failed);
    port.removeEventListener("message", receive);
    port.removeEventListener("messageerror", failed);
    page?.removeEventListener("pagehide", pageHide);
    port.close();
    for (const { completion, timer } of pending.values()) {
      clearTimeout(timer);
      completion.reject(error);
    }
    pending.clear();
  }

  function failed(): void {
    retire(new FileSystemError("unavailable", "worker", mount, "The OPFS worker connection failed."));
  }

  function receive(event: MessageEvent<unknown>): void {
    const reply = ReplySchema.safeParse(event.data);
    if (!reply.success) return failed();
    if (!reply.data.ok && reply.data.id === 0) return retire(toFileSystemError(reply.data.error, "worker"));
    const record = pending.get(reply.data.id);
    if (!record) return;
    pending.delete(reply.data.id);
    clearTimeout(record.timer);
    if (reply.data.ok) record.completion.resolve(reply.data.value);
    else record.completion.reject(toFileSystemError(reply.data.error, "worker"));
  }

  function call(message: CallType): Promise<ReplyValueType> {
    if (closed || (closing && message.operation !== "close")) {
      return Promise.reject(
        new FileSystemError("invalid-operation", message.operation, mount, "The worker session is closed."),
      );
    }
    if (pending.size >= maxPending && message.operation !== "close") {
      return Promise.reject(
        new FileSystemError("invalid-operation", message.operation, mount, "The worker session is busy."),
      );
    }
    const id = ++next;
    const completion = Promise.withResolvers<ReplyValueType>();
    const timer = setTimeout(() => {
      try {
        port.postMessage({ id: ++next, operation: "close" });
      } catch {
        // The transport may have disconnected before the deadline fired.
      } finally {
        retire(
          new FileSystemError(
            "unavailable",
            message.operation,
            mount,
            "The worker reply timed out. The operation outcome is unknown.",
          ),
        );
      }
    }, replyTimeoutMs);
    pending.set(id, { completion, timer });
    try {
      port.postMessage({ ...message, id });
    } catch (error) {
      pending.delete(id);
      clearTimeout(timer);
      completion.reject(toFileSystemError(error, message.operation, mount));
    }
    return completion.promise;
  }

  function close(): Promise<void> {
    return closing ??= closed ? Promise.resolve() : call({ operation: "close" }).then(() => {}).finally(() => {
      retire(new FileSystemError("aborted", "close", mount, "The worker session closed."));
    });
  }

  function pageHide(event: PageTransitionEvent): void {
    if (!event.persisted) void close().catch(() => {});
  }

  try {
    errors?.addEventListener("error", failed);
    port.addEventListener("message", receive);
    port.addEventListener("messageerror", failed);
    port.start();
    const lease = await call({ operation: "connect", version: 1, mount });
    if (typeof lease !== "number" || !Number.isSafeInteger(lease) || lease < 300 || lease > 2_147_483_647) {
      throw new FileSystemError("unavailable", "connect", mount, "The worker did not grant a lease.");
    }
    heartbeatTimer = setInterval(() => {
      try {
        port.postMessage({ operation: "ping" });
      } catch {
        failed();
      }
    }, Math.floor(lease / 3));
    page?.addEventListener("pagehide", pageHide);
  } catch (error) {
    const mapped = toFileSystemError(error, "connect", mount);
    retire(mapped);
    throw mapped;
  }
  return {
    mount,
    async readFile(path) {
      const value = await call({ operation: "read", path });
      if (value instanceof Uint8Array) return value;
      throw new FileSystemError("unavailable", "read", path, "The worker returned invalid file bytes.");
    },
    async writeFile(path, data, options) {
      if ((typeof data === "string" ? data.length : data.byteLength) > maxBytes) {
        throw new FileSystemError("too-large", "write", path, "Worker writes are limited to 8 MiB.");
      }
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
      if (bytes.byteLength > maxBytes) {
        throw new FileSystemError("too-large", "write", path, "Worker writes are limited to 8 MiB.");
      }
      await call({ operation: "write", path, bytes, parents: options?.parents ?? false });
    },
    async stat(path) {
      const value = await call({ operation: "stat", path });
      if (value && typeof value === "object" && "kind" in value) {
        if (value.kind === "file") return value;
        const { lastModified, ...directory } = value;
        return lastModified === undefined ? directory : { ...directory, lastModified };
      }
      throw new FileSystemError("unavailable", "stat", path, "The worker returned invalid metadata.");
    },
    close,
    [Symbol.asyncDispose]: close,
  };
}
