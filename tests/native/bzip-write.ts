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

/** Buffered foreign writers match the portable bytes and work at both full and tight admission. */
export async function bzipParallelWriteEquivalence(native: Native): Promise<void> {
  const write = native.writeBzipParallel!;
  for (const name of ["empty", "binary", "multiblock"]) {
    const plain = decodeBase64(fixture.fixtures.find((item) => item.name === name)!.body);
    const backing = new Uint8Array(plain.length + 7);
    backing.fill(0xa5);
    backing.set(plain, 3);
    const input = backing.subarray(3, 3 + plain.length);
    const portable = createBzipEncoder(createByteSource(plain));
    const expected = new Uint8Array(await new Response(portable.stream).arrayBuffer());
    const proof = await portable.finished;
    const options = { workers: 4, maxMemoryBytes: 16 * 1024 * 1024 };
    const wide = write(input, expected.length + 1, options);
    expect(wide.bytes).toEqual(expected);
    expect(wide).toMatchObject({
      inputBytes: plain.length,
      outputBytes: expected.length,
      blocks: proof.blocks,
      steps: proof.steps,
      lanes: Math.min(4, proof.blocks),
    });
    expect(wide.memoryBytes).toBeLessThanOrEqual(options.maxMemoryBytes);
    const tight = write(input, expected.length, {
      ...options,
      maxOutputBytes: expected.length,
      maxSteps: proof.steps,
    });
    expect(tight.bytes).toEqual(expected);
    expect(tight.steps).toBe(proof.steps);
    expect(tight.lanes).toBe(plain.length ? 1 : 0);
    expect(input).toEqual(plain);
    expect(backing[0]).toBe(0xa5);
    expect(backing[backing.length - 1]).toBe(0xa5);
    expect(() => write(input, expected.length, { ...options, maxSteps: proof.steps - 1 })).toThrow("admitted work");
    expect(() => write(input, expected.length - 1, options)).toThrow("admitted work");
    if (proof.blocks) {
      expect(() => write(input, expected.length, { ...options, maxBlocks: proof.blocks - 1 })).toThrow("admitted work");
    }
  }
  expect(() => write(new Uint8Array(), 14, { workers: 5 })).toThrow(RangeError);
}

/** Drive the public threaded stream with several bounded input reads and many small output chunks. */
export async function bzipThreadedWriteEquivalence(native: Native): Promise<void> {
  for (const name of ["empty", "multiblock"]) {
    const plain = decodeBase64(fixture.fixtures.find((item) => item.name === name)!.body);
    const source = createByteSource(plain);
    const reference = createBzipEncoder(source);
    const expected = new Uint8Array(await new Response(reference.stream).arrayBuffer());
    const proof = await reference.finished;
    const options = {
      encoderBackend: "native" as const,
      native,
      nativeWorkers: 4,
      outputChunkBytes: 107,
      maxOutputBytes: expected.length,
      maxMemoryBytes: 16 * 1024 * 1024,
    };
    for (const tight of [false, true]) {
      const writer = createBzipEncoder(source, tight ? { ...options, maxSteps: proof.steps } : options);
      const actual = new Uint8Array(await new Response(writer.stream).arrayBuffer());
      const receipt = await writer.finished;
      expect(actual).toEqual(expected);
      expect(receipt).toMatchObject({
        status: "complete",
        steps: proof.steps,
        blocks: proof.blocks,
        work: proof.work,
        lanes: plain.length ? (tight ? 1 : 4) : 0,
      });
      expect(receipt.memoryBytes).toBeLessThanOrEqual(options.maxMemoryBytes);
    }
    const refused = createBzipEncoder(source, { ...options, maxOutputBytes: expected.length - 1 });
    await expect(new Response(refused.stream).arrayBuffer()).rejects.toMatchObject({ code: "budget-exceeded" });
    await expect(refused.finished).rejects.toMatchObject({ code: "budget-exceeded" });
  }
}
