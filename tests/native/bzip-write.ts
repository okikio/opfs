import { decodeBase64 } from "@std/encoding/base64";
import { expect } from "@std/expect";
import { createBzipEncoder } from "#src/codec/bzip/write.ts";
import type { Native } from "#src/native/types.ts";
import { createByteSource } from "#src/source.ts";
import fixture from "../fixtures/bzip/independent.json" with { type: "json" };

/** Verify the same public stream, bytes, and work through each native writer. */
export async function bzipWriteEquivalence(native: Native): Promise<void> {
  for (const name of ["empty", "binary", "multiblock", "long-run"]) {
    const plain = decodeBase64(fixture.fixtures.find((item) => item.name === name)!.body);
    const source = createByteSource(plain);
    const portable = createBzipEncoder(source);
    const expected = new Uint8Array(await new Response(portable.stream).arrayBuffer());
    const encode = createBzipEncoder(source, {
      encoderBackend: "native",
      native,
      outputChunkBytes: 113,
      maxOutputBytes: expected.length,
    });
    const body = new Uint8Array(await new Response(encode.stream).arrayBuffer());
    expect(body).toEqual(expected);
    const { memoryBytes, ...receipt } = await encode.finished;
    const { memoryBytes: _, ...reference } = await portable.finished;
    expect(receipt).toEqual(reference);
    expect(memoryBytes).toBeLessThanOrEqual(8 * 1024 * 1024);
  }
}
