/** Hosts one fixed OPFS mount and isolates each connected port's lifetime. @module */
import { createOpfsAdapter } from "../backend/opfs/adapter.ts";
import { FileSystemError, toFileSystemError } from "../error.ts";
import { createFileSystem } from "../filesystem/mod.ts";
import type { FileSystem } from "../filesystem/types.ts";
import { normalizePath, splitPath } from "../path.ts";
import {
  maxBytes,
  maxPending,
  type OperationType,
  type ReplyType,
  type ReplyValueType,
  RequestSchema,
} from "./protocol.ts";

/** Fixed host policy. The caller of the browser client cannot change these options. */
export interface ServeOpfsWorkerOptionsType {
  /** Absolute OPFS directory shared by the ports accepted by this server. */
  readonly mount: string;
  /** Maximum time without a heartbeat, including after a tab crashes. Defaults to two minutes. */
  readonly idleTimeoutMs?: number;
}

/** Creates one fixed mount and accepts dedicated ports admitted by the application. */
export function serveOpfsPort(options: ServeOpfsWorkerOptionsType): (port: MessagePort) => void {
  const mount = normalizePath(options.mount);
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 300 || idleTimeoutMs > 2_147_483_647) {
    throw new RangeError("idleTimeoutMs must be between 300 and 2,147,483,647 milliseconds.");
  }
  let fileSystem: Promise<FileSystem> | undefined;
  const admitted = new WeakSet<MessagePort>();
  async function open(): Promise<FileSystem> {
    let root = await navigator.storage.getDirectory();
    for (const part of splitPath(mount)) root = await root.getDirectoryHandle(part, { create: true });
    return createFileSystem(createOpfsAdapter(root), { coordination: "auto" });
  }

  /** One port owns one cancellation signal and a finite set of admitted operations. */
  return (port) => {
    if (admitted.has(port)) throw new TypeError("This OPFS host already owns the port.");
    admitted.add(port);
    const owner = new AbortController();
    const active = new Map<number, Promise<void>>();
    let connected = false;
    let closing = false;
    let deadline: ReturnType<typeof setTimeout>;

    function error(id: number, operation: string, reason: unknown): ReplyType {
      const mapped = toFileSystemError(reason, operation);
      return {
        id,
        ok: false,
        error: {
          name: "FileSystemError",
          code: mapped.code,
          operation: mapped.operation,
          path: mapped.path,
          message: mapped.message,
        },
      };
    }

    async function close(reply: ReplyType): Promise<void> {
      if (closing) return;
      closing = true;
      clearTimeout(deadline);
      port.removeEventListener("message", receive);
      owner.abort(new DOMException("The worker session closed.", "AbortError"));
      try {
        await Promise.allSettled(active.values());
        try {
          port.postMessage(reply);
        } catch {
          // Abort and drain still own cleanup when the peer cannot receive its acknowledgement.
        }
      } finally {
        // Let the queued acknowledgement reach the peer before disentangling the port.
        setTimeout(() => port.close(), 1000);
      }
    }

    function reset(): void {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        void close(
          error(0, "worker", new FileSystemError("unavailable", "worker", mount, "The worker session expired.")),
        );
      }, connected ? idleTimeoutMs : 30_000);
    }

    async function perform(request: Exclude<OperationType, { operation: "close" }>): Promise<ReplyValueType> {
      const signal = owner.signal;
      if (request.operation === "connect") {
        if (connected || request.mount !== mount) {
          throw new FileSystemError(
            "invalid-operation",
            "connect",
            mount,
            "The requested mount does not match the worker mount.",
          );
        }
        fileSystem ??= open().catch((cause) => {
          fileSystem = undefined;
          throw cause;
        });
        await fileSystem;
        signal.throwIfAborted();
        connected = true;
        reset();
        return idleTimeoutMs;
      }
      if (!connected || !fileSystem) {
        throw new FileSystemError("invalid-operation", request.operation, mount, "Connect first.");
      }
      const fs = await fileSystem;
      switch (request.operation) {
        case "read": {
          // Native OPFS range reads bound the snapshot before it is materialized.
          const bytes = await fs.readFile(request.path, { length: maxBytes + 1, signal });
          if (bytes.byteLength > maxBytes) {
            throw new FileSystemError("too-large", "read", request.path, "Worker reads are limited to 8 MiB.");
          }
          return new Uint8Array(bytes);
        }
        case "stat":
          return await fs.stat(request.path, { signal });
        case "write":
          await fs.writeFile(request.path, request.bytes, { parents: request.parents, signal });
          return;
      }
    }

    function receive(event: MessageEvent<unknown>): void {
      const parsed = RequestSchema.safeParse(event.data);
      if (!parsed.success) {
        void close(
          error(0, "worker", new FileSystemError("invalid-operation", "worker", mount, "Invalid worker request.")),
        );
        return;
      }
      const request = parsed.data;
      reset();
      if (request.operation === "ping") return;
      if (request.operation === "close") {
        void close({ id: request.id, ok: true, value: undefined });
        return;
      }
      if (active.has(request.id) || active.size >= maxPending || (request.operation === "connect" && active.size)) {
        void close(
          error(0, "worker", new FileSystemError("invalid-operation", "worker", mount, "Invalid worker admission.")),
        );
        return;
      }
      const result = perform(request).then(
        (value) => port.postMessage({ id: request.id, ok: true, value } satisfies ReplyType),
        (reason) => port.postMessage(error(request.id, request.operation, reason)),
      ).finally(() => active.delete(request.id));
      active.set(request.id, result);
      void result.catch(() => {
        void close(
          error(0, "worker", new FileSystemError("unavailable", "worker", mount, "Could not send the worker reply.")),
        );
      });
    }

    port.addEventListener("message", receive);
    try {
      port.start();
      reset();
    } catch (cause) {
      port.removeEventListener("message", receive);
      port.close();
      throw cause;
    }
  };
}

/** Creates a SharedWorker connect listener backed by one fixed mount. */
export function serveOpfsWorker(options: ServeOpfsWorkerOptionsType): (event: MessageEvent) => void {
  const attach = serveOpfsPort(options);
  return (event) => {
    for (const port of event.ports) attach(port);
  };
}
