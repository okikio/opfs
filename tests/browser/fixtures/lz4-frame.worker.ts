/// <reference lib="webworker" />

import { createLz4Decoder, createLz4SequenceDecoder, type Lz4SequenceResultType } from "#src/codec/lz4/mod.ts";
import { createEmbeddedWasmNative, type WasmVariantType } from "#src/native/embedded.ts";
import { createRawEmbeddedWasmNative } from "#src/native/embedded-raw.ts";
import { createWasmNative } from "#src/native/wasm.ts";

export interface Lz4RequestType {
  readonly input: ArrayBuffer | SharedArrayBuffer;
  readonly output?: SharedArrayBuffer;
  readonly length: number;
  readonly variant: WasmVariantType | "typescript";
  readonly delivery: "raw" | "inline" | "gzip";
  readonly mixed?: true;
}

interface DecodedType {
  readonly output: Uint8Array<ArrayBuffer>;
  readonly receipt?: Lz4SequenceResultType;
}

async function decode(request: Lz4RequestType): Promise<DecodedType> {
  const input = new Uint8Array(request.input);
  if (request.variant === "typescript") {
    const frame = createLz4Decoder(new Blob([input.slice()]).stream(), {
      maxSourceBytes: input.length,
      maxDecodedBytes: request.length,
    });
    const output = new Uint8Array(await new Response(frame.stream).arrayBuffer());
    await frame.finished;
    return { output };
  }
  const variant = request.variant;
  using native = request.delivery === "inline"
    ? await createRawEmbeddedWasmNative(variant)
    : request.delivery === "gzip"
    ? await createEmbeddedWasmNative(variant)
    : await createWasmNative(await fetch(variant === "simd" ? "/src/native/opfs-simd.wasm" : "/src/native/opfs.wasm"));
  if (request.mixed) {
    const sequence = createLz4SequenceDecoder(new Blob([input.slice()]).stream(), {
      native,
      sequenceBackend: "native",
      allowLegacy: true,
      maxSourceBytes: input.length,
      maxDecodedBytes: request.length,
    });
    const output = new Uint8Array(await new Response(sequence.stream).arrayBuffer());
    return { output, receipt: await sequence.finished };
  }
  if (!native.createLz4FrameDecoder) throw new TypeError("Missing native LZ4 frame reader.");
  using frame = native.createLz4FrameDecoder({
    maxSourceBytes: input.length,
    maxDecodedBytes: request.length,
    maxBlockBytes: 65536,
  });
  const output = new Uint8Array(request.length);
  let read = 0;
  let written = 0;
  while (true) {
    const end = Math.min(read + 113, input.length);
    const next = frame.step(input.subarray(read, end), 419, end === input.length);
    read += next.read;
    output.set(next.bytes, written);
    written += next.bytes.length;
    if (next.status === "done") {
      if (written !== request.length || read !== input.length) throw new Error("LZ4 frame completion was short.");
      return { output };
    }
    if (!next.read && !next.bytes.length) throw new Error("LZ4 decoder did not advance.");
  }
}

globalThis.addEventListener("message", async ({ data }: MessageEvent<Lz4RequestType>) => {
  try {
    const { output, receipt } = await decode(data);
    if (data.output) {
      new Uint8Array(data.output).set(output);
      globalThis.postMessage({ done: true, receipt });
    } else {
      globalThis.postMessage({ output, receipt }, { transfer: [output.buffer] });
    }
  } catch (error) {
    globalThis.postMessage({ error: String(error) });
  }
}, { once: true });
