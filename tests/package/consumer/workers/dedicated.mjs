import { deepStrictEqual } from "node:assert/strict";
import { Worker } from "node:worker_threads";

/** Adapt a real thread to the Web Worker shape and record when OPFS joins it. */
export function workers(script, workerData) {
  const opened = new Set();
  const retired = [];
  return {
    createWorker() {
      const thread = new Worker(script, { workerData });
      const events = new EventTarget();
      opened.add(thread);
      let retirement;
      thread.on("message", (data) => events.dispatchEvent(new MessageEvent("message", { data })));
      thread.on("messageerror", () => events.dispatchEvent(new Event("messageerror")));
      thread.on("error", () => events.dispatchEvent(new Event("error")));
      return {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        postMessage: (message, transfer) => thread.postMessage(message, transfer),
        terminate() {
          return retirement ??= Promise.resolve(thread.terminate()).then(() => retired.push(thread));
        },
      };
    },
    assertRetired() {
      deepStrictEqual(retired.length, 2, "The operation must join both Workers");
      deepStrictEqual(opened.size, 2, "The operation must use two separate Workers");
    },
    async cleanup() {
      await Promise.all([...opened].filter((thread) => !retired.includes(thread)).map((thread) => thread.terminate()));
    },
  };
}
