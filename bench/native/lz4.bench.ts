/**
 * Question: how much faster does the LZ4 decoder run with the Wasm, Node-API and C ABI block kernels than with the
 * TypeScript kernel?
 *
 * Each lane decodes the same independent liblz4 frames through `createLz4Decoder`, so the time includes the frame,
 * the work ledger and the output chunks that every backend shares. Three frames cover the shapes that matter:
 *
 * - `independent`: 130 KiB of mostly literal bytes in independent blocks with block and content checksums.
 * - `dependent`: the same 130 KiB as linked blocks, about half matches.
 * - `block7`: 1.05 MiB that is almost all long overlapping matches.
 *
 * Every lane checks its bytes against the fixture's decoded body before timing. Read MiB/s from the decoded size and
 * the reported time. See `backends.ts` for which lanes load.
 */
import { bench, do_not_optimize } from "mitata";
import { decodeBase64 } from "@std/encoding/base64";
import { createLz4Decoder } from "../../src/codec/lz4/mod.ts";
import type { Native } from "../../src/native/types.ts";
import fixtures from "../../tests/fixtures/lz4/independent.json" with { type: "json" };
import { report } from "../harness/result.ts";
import { backends } from "./backends.ts";

/** Borrows the frame in 64 KiB chunks, as a file stream would give it. */
function input(bytes: Uint8Array): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(at, at + 65536));
      at += 65536;
    },
  }, { highWaterMark: 0 });
}

/** Decodes the whole frame and returns the decoded bytes, or only their count when `keep` is false. */
async function decode(frame: Uint8Array, native: Native, keep: boolean): Promise<Uint8Array | number> {
  const decoder = createLz4Decoder(input(frame), { native, maxBlockBytes: 4 * 1024 * 1024 });
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of decoder.stream) {
    size += part.length;
    if (keep) parts.push(part);
  }
  await decoder.finished;
  if (!keep) return size;
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const kernels = await backends();
for (const name of ["independent", "dependent", "block7"] as const) {
  const frame = decodeBase64(fixtures.frames[name].archive);
  const body = decodeBase64(fixtures.frames[name].body);
  for (const native of kernels) {
    const bytes = await decode(frame, native, true) as Uint8Array;
    if (bytes.length !== body.length || bytes.some((value, index) => value !== body[index])) {
      throw new Error(`${native.backend} decoded ${name} differently from the fixture body.`);
    }
    bench(
      `lz4/${name} ${body.length}B ${native.backend}`,
      async () => do_not_optimize(await decode(frame, native, false)),
    );
  }
}
await report();
for (const native of kernels) (native as Partial<Disposable>)[Symbol.dispose]?.();
