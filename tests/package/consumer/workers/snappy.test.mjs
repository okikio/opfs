/** Exercise the installed Wasm files through two dedicated Workers with imported linear memory. */
import { deepStrictEqual, rejects } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { Worker } from "node:worker_threads";
import {
  compileEmbeddedSharedWasm,
  compileSharedWasm,
  readSharedSnappy,
  writeSharedSnappy,
} from "@okikio/opfs/native/shared";
import { createByteSource } from "@okikio/opfs/source";
import { assertBytes, fromBase64 } from "../bytes.mjs";
import fixture from "../data/archive/snappy.json" with { type: "json" };
import { finish } from "../finish.mjs";

const wire = fromBase64(fixture.wire);
const first = new TextEncoder().encode("opfs".repeat(16384));
const last = new TextEncoder().encode("123456789");
const input = new Uint8Array(first.length + last.length);
input.set(first);
input.set(last, first.length);

/** Adapt a real thread to the Web Worker shape and record when OPFS joins it. */
function workers(direction) {
  const opened = new Set();
  const retired = [];
  return {
    createWorker() {
      const thread = new Worker(new URL("./snappy.mjs", import.meta.url), { workerData: direction });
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
      deepStrictEqual(retired.length, 2, direction + " must join both Workers");
      deepStrictEqual(opened.size, 2, direction + " must use two separate Workers");
    },
    async cleanup() {
      await Promise.all([...opened].filter((thread) => !retired.includes(thread)).map((thread) => thread.terminate()));
    },
  };
}

for (const variant of ["scalar", "simd"]) {
  for (const delivery of ["raw", "inline", "gzip"]) {
    it(`packed shared Snappy ${delivery} ${variant} reads and writes exact framed packets`, async () => {
      const stem = variant === "simd" ? "opfs-simd" : "opfs";
      const url = new URL(import.meta.resolve(`@okikio/opfs/native/shared/${stem}.wasm`));
      const module = delivery === "raw"
        ? await compileSharedWasm(await readFile(url))
        : await compileEmbeddedSharedWasm(variant, delivery);
      const writer = workers("write");
      try {
        const packets = await Array.fromAsync(writeSharedSnappy(createByteSource(input), {
          module,
          createWorker: writer.createWorker,
          workers: 2,
        }));
        deepStrictEqual(packets.length, 3);
        assertBytes(packets[0], wire.subarray(0, 10));
        assertBytes(packets[1], wire.subarray(...fixture.compressed));
        assertBytes(packets[2], wire.subarray(...fixture.stored));
        writer.assertRetired();
      } finally {
        await writer.cleanup();
      }

      const reader = workers("read");
      try {
        const chunks = await Array.fromAsync(readSharedSnappy(createByteSource(wire), {
          module,
          createWorker: reader.createWorker,
          workers: 2,
        }));
        deepStrictEqual(chunks.length, 3);
        assertBytes(chunks[0], first);
        assertBytes(chunks[1], last);
        deepStrictEqual(chunks[2].length, 0);
        reader.assertRetired();
      } finally {
        await reader.cleanup();
      }
    });
  }
}

it("packed shared Snappy rejects a corrupt second packet and joins both Workers", async () => {
  const module = await compileEmbeddedSharedWasm("simd", "gzip");
  const damaged = wire.slice();
  damaged[fixture.stored[0] + 4] ^= 1;
  const reader = workers("read");
  const cursor = readSharedSnappy(createByteSource(damaged), { module, createWorker: reader.createWorker, workers: 2 });
  const failures = [];
  try {
    assertBytes((await cursor.next()).value, first);
    await rejects(cursor.next(), /CRC32C/u);
    reader.assertRetired();
  } catch (reason) {
    failures.push(reason);
  } finally {
    await finish([reader.cleanup, () => cursor.return()], failures);
  }
});
