import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { readSnappy, writeSnappy } from "#src/archive/snappy.ts";
import { type ByteSource, createByteSource } from "#src/source.ts";
import { snappyWriteCases } from "./fixtures/snappy/cases.ts";

const identifier = Uint8Array.of(255, 6, 0, 0, 115, 78, 97, 80, 112, 89);

describe("Snappy framed writer", () => {
  it("matches the independent check string and emits an identifier for empty input", async () => {
    const bytes = new TextEncoder().encode("123456789");
    const packets = await Array.fromAsync(writeSnappy(createByteSource(bytes), { strategy: "stored" }));
    expect(packets).toEqual([
      identifier,
      Uint8Array.of(1, 13, 0, 0, 229, 176, 138, 199, ...bytes),
    ]);
    expect(await Array.fromAsync(writeSnappy(createByteSource(new Uint8Array())))).toEqual([identifier]);
  });

  it("compresses repeated bytes, stores noise, and uses independent 64 KiB chunks", async () => {
    const { bytes } = snappyWriteCases().find(({ name }) => name === "mixed")!;
    const packets = await Array.fromAsync(writeSnappy(createByteSource(bytes)));
    expect(packets.map((packet) => packet[0])).toEqual([255, 0, 1, 1]);
    expect(packets[1]!.length).toBeLessThan(65536);
    expect(packets[2]!.length).toBe(65536 + 8);
    expect(packets[3]!.length).toBe(9 + 8);
    expect(packets.every((packet) => packet.buffer instanceof ArrayBuffer)).toBe(true);
  });

  it("preserves full plaintext across literal, copy and frame boundaries", async () => {
    for (const { bytes } of snappyWriteCases()) {
      const packets = await Array.fromAsync(writeSnappy(createByteSource(bytes)));
      const wire = new Uint8Array(await new Blob(packets).arrayBuffer());
      const blocks = await Array.fromAsync(readSnappy(createByteSource(wire)));
      expect(new Uint8Array(await new Blob(blocks.map((block) => new Uint8Array(block))).arrayBuffer())).toEqual(bytes);
    }
  });

  it("reads no further after early return or cancellation", async () => {
    const calls: [number, number][] = [];
    const source: ByteSource = {
      size: 65537,
      stability: "caller",
      async read(offset, length) {
        calls.push([offset, length]);
        return new Uint8Array(length);
      },
    };
    const stream = writeSnappy(source);
    expect((await stream.next()).value).toEqual(identifier);
    expect(calls).toEqual([]);
    await stream.next();
    await stream.return(undefined);
    expect(calls).toEqual([[0, 65536]]);

    const controller = new AbortController();
    const cancelled = writeSnappy(source, { signal: controller.signal });
    await cancelled.next();
    const reason = new Error("Writing cancelled");
    controller.abort(reason);
    await expect(cancelled.next()).rejects.toBe(reason);
    expect(calls).toEqual([[0, 65536]]);
  });

  it("charges exact wire bytes and refuses a second extent before reading past a request limit", async () => {
    const bytes = new TextEncoder().encode("123456789");
    const source = createByteSource(bytes);
    expect((await Array.fromAsync(writeSnappy(source, { maxOutputBytes: 27 }))).length).toBe(2);
    await expect(Array.fromAsync(writeSnappy(source, { maxOutputBytes: 26 }))).rejects.toMatchObject({
      code: "budget-exceeded",
    });
    const calls: number[] = [];
    const limited = writeSnappy({
      size: 65537,
      stability: "caller",
      async read(offset, length) {
        calls.push(offset);
        return new Uint8Array(length);
      },
    }, { maxRequests: 1 });
    await limited.next();
    await limited.next();
    await expect(limited.next()).rejects.toMatchObject({ code: "budget-exceeded" });
    expect(calls).toEqual([0]);
  });
});
