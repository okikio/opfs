/** One outstanding request on an exclusively owned dedicated Worker. @module */
/** Endpoint on which a worker receives requests and publishes replies. The application owns its lifetime. */
export type WorkerMessageScope = Pick<MessagePort, "addEventListener" | "removeEventListener" | "postMessage">;

/** Caller-owned dedicated worker. A request borrows its messaging endpoint and leaves termination to the owner. */
export type DedicatedWorkerType = Pick<
  Worker,
  "postMessage" | "addEventListener" | "removeEventListener" | "terminate"
>;

/** Observe the reply, message failure, timeout or abort and retire all request listeners. */
export function requestWorker<Data, Result>(
  worker: DedicatedWorkerType,
  message: unknown,
  label: string,
  signal: AbortSignal,
  timeout: number,
  receive: (data: Data) => Result,
  transfer: Transferable[] = [],
): Promise<Result> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const off = () => {
      clearTimeout(timer);
      worker.removeEventListener("message", received);
      worker.removeEventListener("error", failed);
      worker.removeEventListener("messageerror", failed);
      signal.removeEventListener("abort", cancelled);
    };
    const fail = (reason: unknown) => {
      off();
      reject(reason);
    };
    const received = ({ data }: MessageEvent<Data>) => {
      try {
        const result = receive(data);
        off();
        resolve(result);
      } catch (reason) {
        fail(reason);
      }
    };
    const failed = () => fail(new Error(`The ${label} Worker failed.`));
    const cancelled = () => fail(signal.reason);
    const timer = setTimeout(() => fail(new Error(`The ${label} Worker did not reply in time.`)), timeout);
    try {
      signal.addEventListener("abort", cancelled, { once: true });
      worker.addEventListener("message", received);
      worker.addEventListener("error", failed);
      worker.addEventListener("messageerror", failed);
      signal.throwIfAborted();
      worker.postMessage(message, transfer);
    } catch (reason) {
      fail(reason);
    }
  });
}
