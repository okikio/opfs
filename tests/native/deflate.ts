/** Common checks for the same exact DEFLATE operation through each foreign host. @module */
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync, inflateRawSync, inflateSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { expect } from "@std/expect";
import type { DeflateRead, DeflateWrite } from "#src/native/deflate.ts";

import { compressStream, decompressStream } from "#src/codec/native.ts";
import { createCompressedTar, scanCompressedTar } from "#src/archive/tar/compress.ts";
import { openZip } from "#src/archive/zip/mod.ts";
import { createByteSource } from "#src/source.ts";
import type { Native } from "#src/native/types.ts";
import { presetZlib, zlibDictionaries, zlibDictionaryWrites } from "#tests/harness/zlib-dictionary.ts";
import { zipFixture } from "#tests/harness/zip.ts";

const root = new URL("../../crates/core/tests/fixtures/deflate/", import.meta.url);

export async function deflateEquivalence(read: DeflateRead): Promise<void> {
  for (
    const [name, format, length] of [
      ["stored.raw", "deflate-raw", 1001],
      ["fixed.raw", "deflate-raw", 70113],
      ["dynamic.raw", "deflate-raw", 135001],
      ["dynamic.zlib", "deflate", 135001],
      ["dynamic.gzip", "gzip", 135001],
    ] as const
  ) {
    const input = new Uint8Array(await readFile(new URL(name, root)));
    const expected = Uint8Array.from({ length }, (_, index) => ((index % 7001) * 23) % 251);
    expect(read(input, format, length)).toEqual(expected);
    expect(() => read(input, format, length - 1)).toThrow();
    expect(() => read(input.subarray(0, -1), format, length)).toThrow();
    if (format !== "deflate-raw") {
      input[input.length - 1] = input[input.length - 1]! ^ 1;
      expect(() => read(input, format, length)).toThrow("checksum");
    }
  }
  expect(() => read(new Uint8Array(), "gzip", 16 * 1024 * 1024 + 1)).toThrow("buffered profile");
  expect(read(Uint8Array.of(3, 0), "deflate-raw", 0)).toEqual(new Uint8Array());
}

/** Verify write framing and exact bytes with Python wire digests and an independent decoder. */
export async function deflateWriteEquivalence(write: DeflateWrite): Promise<void> {
  const manifest = await readFile(new URL("write.tsv", root), "utf8");
  for (const row of manifest.trim().split("\n")) {
    const [wrap, count, digest] = row.split("\t");
    const format = wrap === "gzip" ? "gzip" : wrap === "zlib" ? "deflate" : "deflate-raw";
    const consume = wrap === "gzip" ? gunzipSync : wrap === "zlib" ? inflateSync : inflateRawSync;
    const length = Number(count);
    const view = new Uint8Array(length + 2);
    const plain = view.subarray(1, -1);
    for (let at = 0; at < length; at++) plain[at] = (at * 73 + Math.floor(at / 17)) % 251;
    const packed = write(plain, format);
    expect(createHash("sha256").update(packed).digest("hex")).toBe(digest);
    expect(new Uint8Array(consume(packed, { maxOutputLength: Math.max(1, length) }))).toEqual(plain);
    expect(() => write(plain, format, packed.length - 1)).toThrow("buffered profile");
  }

  expect(() => write(new Uint8Array(16 * 1024 * 1024 + 1), "gzip")).toThrow("buffered profile");
  expect(() => write(new Uint8Array(), "gzip", 1.25)).toThrow(RangeError);
  const saved = write(Uint8Array.of(1), "gzip");
  const snapshot = saved.slice();
  write(new Uint8Array(135001), "gzip");
  expect(saved).toEqual(snapshot);
}

/** Verify that the public stream actually opens and retires the preset-dictionary binding. */
export async function zlibDictionaryEquivalence(native: Native): Promise<void> {
  const create = native.createZlibDictionaryDecoder?.bind(native);
  if (!create) throw new Error("The backend does not expose a zlib dictionary stream.");
  let opened = 0;
  let closed = 0;
  const tracked: Native = {
    ...native,
    createZlibDictionaryDecoder(dictionary, limits) {
      const decoder = create(dictionary, limits);
      opened++;
      return {
        step: decoder.step.bind(decoder),
        [Symbol.dispose]() {
          closed++;
          decoder[Symbol.dispose]();
        },
      };
    },
  };
  for (
    const { dictionary, wire, expected } of zlibDictionaries(
      await readFile(new URL("zlib-dictionary.tsv", root), "utf8"),
    )
  ) {
    const read = async (input: Uint8Array, zlibDictionary: Uint8Array) => {
      let cursor = 0;
      const source = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (cursor === input.length) return controller.close();
          controller.enqueue(input.subarray(cursor, ++cursor));
        },
      }, { highWaterMark: 0 });
      const stream = decompressStream(source, "deflate", {
        native: tracked,
        zlibDictionary,
        inputChunkBytes: 1,
        outputChunkBytes: 19,
        maxSourceBytes: wire.length,
        maxDecodedBytes: expected.length,
        maxOutputBytes: expected.length,
      });
      return new Uint8Array(await new Response(stream).arrayBuffer());
    };
    const mutable = dictionary.slice();
    const pending = read(wire, mutable);
    mutable.fill(0);
    expect(await pending).toEqual(expected);
    const wrong = dictionary.slice();
    wrong[0] = wrong[0]! ^ 1;
    await expect(read(wire, wrong)).rejects.toThrow("checksum");
    await expect(read(wire.subarray(0, 5), dictionary)).rejects.toThrow();
    const corrupt = wire.slice();
    corrupt[corrupt.length - 1] = corrupt[corrupt.length - 1]! ^ 1;
    await expect(read(corrupt, dictionary)).rejects.toThrow("checksum");
  }
  expect(opened).toBe(8);
  expect(closed).toBe(opened);
}

/** Verify preset encoding and closure through the real foreign writer selected by the public stream. */
export async function zlibDictionaryWriteEquivalence(native: Native): Promise<void> {
  const create = native.createZlibDictionaryEncoder?.bind(native);
  if (!create) throw new Error("The backend does not expose a zlib dictionary writer.");
  let closed = 0;
  const tracked: Native = {
    ...native,
    createZlibDictionaryEncoder(dictionary, limits) {
      const encoder = create(dictionary, limits);
      return {
        step: encoder.step.bind(encoder),
        [Symbol.dispose]() {
          ++closed;
          encoder[Symbol.dispose]();
        },
      };
    },
  };
  const vectors = zlibDictionaryWrites(await readFile(new URL("zlib-dictionary-write.tsv", root), "utf8"));
  for (const { dictionary, plain, wire } of vectors) {
    const source = new Blob([plain]).stream();
    const options = {
      native: tracked,
      zlibDictionary: dictionary,
      maxOutputBytes: wire.length,
      outputChunkBytes: 7,
      maxCodecChunkBytes: 13,
      inputChunkBytes: 971,
    };
    const result = new Uint8Array(await new Response(compressStream(source, "deflate", options)).arrayBuffer());
    expect(result).toEqual(wire);
    expect(new Uint8Array(inflateSync(result, { dictionary }))).toEqual(plain);
    const limited = compressStream(new Blob([plain]).stream(), "deflate", {
      ...options,
      maxOutputBytes: wire.length - 1,
    });
    await expect(new Response(limited).arrayBuffer()).rejects.toMatchObject({ code: "budget-exceeded" });
  }
  const empty = compressStream(new Blob().stream(), "deflate", {
    zlibDictionary: new Uint8Array(),
    maxOutputBytes: 8,
    native: tracked,
  });
  const wire = new Uint8Array(await new Response(empty).arrayBuffer());
  expect(wire[1]! & 32).toBe(0);
  expect(inflateSync(wire).byteLength).toBe(0);
  // The too-small ceiling for an empty input with a nonempty dictionary fails before opening a handle.
  expect(closed).toBe(vectors.length * 2);
}

/** Verify that native worker batches share the sequential dictionary and framing contract. */
export async function zlibDictionaryParallelEquivalence(native: Native): Promise<void> {
  const write = native.writeZlibDictionaryParallel?.bind(native);
  if (!write) throw new Error("The backend does not expose a parallel zlib dictionary writer.");
  const dictionary = presetZlib();
  const payload = Uint8Array.from(
    { length: 4 * 128 * 1024 + 31 },
    (_, at) => dictionary[dictionary.length - 900 + at % 900]!,
  );
  const owned = new Uint8Array(payload.length + 7);
  owned.set(payload, 3);
  const view = owned.subarray(3, 3 + payload.length);
  const expected = new Uint8Array(
    await new Response(compressStream(new Blob([payload]).stream(), "deflate", {
      zlibDictionary: dictionary,
      maxChunkBytes: payload.length,
    })).arrayBuffer(),
  );
  for (const workers of [1, 2, 4]) {
    const wire = write(view, dictionary, workers, expected.length);
    expect(wire).toEqual(expected);
    expect(new Uint8Array(inflateSync(wire, { dictionary }))).toEqual(payload);
    expect(() => inflateRawSync(wire.subarray(6, -4))).toThrow();
    expect(() => write(view, dictionary, workers, expected.length - 1)).toThrow();
  }
  expect(view).toEqual(payload);
  const empty = write(new Uint8Array(), new Uint8Array(), 4, 8);
  expect(empty[1]! & 32).toBe(0);
  expect(inflateSync(empty).byteLength).toBe(0);
}

/** Run the same incremental stream, ZIP and lifecycle checks through each backend. */
export async function streamingDeflateEquivalence(native: Native): Promise<void> {
  const create = native.createDeflateDecoder?.bind(native);
  if (!create) throw new Error("The backend does not expose a DEFLATE stream.");
  const expected = Uint8Array.from({ length: 135001 }, (_, index) => ((index % 7001) * 23) % 251);
  for (
    const [name, format] of [["dynamic.raw", "deflate-raw"], ["dynamic.zlib", "deflate"], [
      "dynamic.gzip",
      "gzip",
    ]] as const
  ) {
    const input = new Uint8Array(await readFile(new URL(name, root)));
    let at = 0;
    let requests = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        requests++;
        if (at === input.length) return controller.close();
        const end = Math.min(at + 19, input.length);
        controller.enqueue(input.subarray(at, end));
        at = end;
      },
    }, { highWaterMark: 0 });
    const decoded = decompressStream(source, format, {
      native,
      maxSourceBytes: input.length,
      maxDecodedBytes: expected.length,
      maxOutputBytes: expected.length,
      outputChunkBytes: 257,
      inputChunkBytes: 13,
    });
    expect(source.locked).toBe(false);
    const result = new Uint8Array(await new Response(decoded).arrayBuffer());
    expect(result).toEqual(expected);
    expect(requests).toBe(Math.ceil(input.length / 19) + 1);
    expect(source.locked).toBe(false);
  }

  // A ZIP read has to verify the CRC after collecting the descriptor's selected interval.
  const packed = new Uint8Array(await readFile(new URL("dynamic.raw", root)));
  const zip = await openZip(createByteSource(zipFixture([{ name: "body", bytes: expected, packed }])));
  const result = await zip.read(zip.entries[0]!.id, { offset: 65537, length: 11, verify: true, native });
  expect(result.bytes).toEqual(expected.slice(65537, 65548));
  expect(result.integrity).toBe("checksum-verified");
  expect(result.work.decodedBytes).toBe(expected.length);

  using state = create("deflate-raw", { maxBlocks: 1, maxSourceBytes: 3, maxDecodedBytes: 1 });
  const first = state.step(Uint8Array.of(0x73, 4, 0), 1);
  expect(first).toEqual({ read: 3, bytes: Uint8Array.of(65), status: "input" });
  const final = state.step(new Uint8Array(), 0, true);
  expect(final).toEqual({ read: 0, bytes: new Uint8Array(), status: "done" });
  state[Symbol.dispose]();
  expect(() => state.step(new Uint8Array(), 1)).toThrow("closed");

  const gzip = new Uint8Array(await readFile(new URL("dynamic.gzip", root)));
  gzip[gzip.length - 8] = gzip[gzip.length - 8]! ^ 1;
  const abort = new Error("consumer finished preview");
  let retired: unknown;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(gzip);
    },
    cancel(reason) {
      retired = reason;
    },
  }, { highWaterMark: 0 });
  let closed = 0;
  const tracked: Native = {
    ...native,
    createDeflateDecoder(format, limits) {
      const decoder = create(format, limits);
      return {
        step: decoder.step.bind(decoder),
        [Symbol.dispose]() {
          closed++;
          decoder[Symbol.dispose]();
        },
      };
    },
  };
  const preview = decompressStream(source, "gzip", { native: tracked, outputChunkBytes: 8 }).getReader();
  expect((await preview.read()).value).toEqual(expected.slice(0, 8));
  await preview.cancel(abort);
  expect(retired).toBe(abort);
  expect(source.locked).toBe(false);
  expect(closed).toBe(1);

  const corrupt = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(gzip);
      controller.close();
    },
  });
  await expect(new Response(decompressStream(corrupt, "gzip", { native: tracked })).arrayBuffer()).rejects
    .toMatchObject({ code: "checksum-mismatch" });
  expect(corrupt.locked).toBe(false);
  expect(closed).toBe(2);

  let gzipStateClosed = 0;
  const openMembers = native.createGzipMembersDecoder?.bind(native);
  if (!openMembers) throw new Error("The backend does not expose concatenated gzip.");
  const members: Native = {
    ...native,
    createGzipMembersDecoder(limits) {
      const decoder = openMembers(limits);
      return {
        step: decoder.step.bind(decoder),
        [Symbol.dispose]() {
          gzipStateClosed++;
          decoder[Symbol.dispose]();
        },
      };
    },
  };
  const joined = new Uint8Array([...gzipSync(expected), ...gzipSync(""), ...gzipSync("last member")]);
  const joinedPlain = new Uint8Array(gunzipSync(joined));
  const decode = (input: Uint8Array, maxOutputBytes: number, maxBlocks?: number) =>
    new Response(decompressStream(new Blob([Uint8Array.from(input)]).stream(), "gzip", {
      native: members,
      concatenatedGzip: true,
      inputChunkBytes: 19,
      outputChunkBytes: 251,
      maxChunkBytes: input.length,
      maxOutputBytes,
      ...(maxBlocks !== undefined ? { maxBlocks } : {}),
    })).arrayBuffer();
  expect(new Uint8Array(await decode(joined, joinedPlain.length))).toEqual(joinedPlain);
  await expect(decode(joined, joinedPlain.length - 1)).rejects.toMatchObject({ code: "budget-exceeded" });
  joined[joined.length - 8] = joined[joined.length - 8]! ^ 1;
  await expect(decode(joined, joinedPlain.length)).rejects.toMatchObject({ code: "checksum-mismatch" });
  const emptyMembers = new Uint8Array([...gzipSync(""), ...gzipSync("")]);
  await expect(decode(emptyMembers, 0, 1)).rejects.toMatchObject({ code: "budget-exceeded" });
  expect(new Uint8Array(await decode(emptyMembers, 0, 2))).toEqual(new Uint8Array());
  expect(gzipStateClosed).toBe(5);

  let waiting!: () => void;
  const pendingSource = new Promise<void>((resolve) => {
    waiting = resolve;
  });
  const blocked = new ReadableStream<Uint8Array>({
    pull() {
      waiting();
    },
    cancel(reason) {
      retired = reason;
    },
  }, { highWaterMark: 0 });
  const signal = new AbortController();
  const blockedReader = decompressStream(blocked, "gzip", { native: tracked, signal: signal.signal }).getReader();
  const pending = blockedReader.read();
  await pendingSource;
  signal.abort(abort);
  await expect(pending).rejects.toBe(abort);
  expect(blocked.locked).toBe(false);
  expect(retired).toBe(abort);
  expect(closed).toBe(3);
}

/** Exercise the incremental ABI directly and check its public stream lifecycle. */
export async function streamingDeflateWriteEquivalence(
  native: Native & { readonly writeDeflate: DeflateWrite },
): Promise<void> {
  const open = native.createDeflateEncoder?.bind(native);
  if (!open) throw new Error("The backend does not expose a DEFLATE encoder.");
  const plain = Uint8Array.from({ length: 33001 }, (_, index) => index % 251);

  for (const format of ["deflate-raw", "deflate", "gzip"] as const) {
    const expected = native.writeDeflate(plain, format);
    using state = open(format, { maxSourceBytes: plain.length, maxOutputBytes: expected.length, maxBlocks: 3 });
    const result = new Uint8Array(expected.length);
    let read = 0;
    let written = 0;
    let end = 521;
    while (true) {
      const step = state.step(plain.subarray(read, end), 201, end === plain.length);
      result.set(step.bytes, written);
      written += step.bytes.length;
      read += step.read;
      if (step.status === "done") break;
      expect(step.bytes.length + step.read).toBeGreaterThan(0);
      if (step.status === "input") end = Math.min(end + 521, plain.length);
    }
    expect(read).toBe(plain.length);
    expect(written).toBe(expected.length);
    expect(result).toEqual(expected);

    const source = Uint8Array.from(plain);
    const stream = new ReadableStream<Uint8Array>({
      start(output) {
        output.enqueue(source.subarray(0, 16384));
        output.enqueue(new Uint8Array());
        output.enqueue(source.subarray(16384));
        output.close();
      },
    });
    const encoded = compressStream(stream, format, {
      native,
      maxSourceBytes: plain.length,
      maxDecodedBytes: plain.length,
      maxOutputBytes: expected.length,
      outputChunkBytes: 79,
      inputChunkBytes: 523,
    });
    expect(stream.locked).toBe(false);
    expect(new Uint8Array(await new Response(encoded).arrayBuffer())).toEqual(expected);
    expect(stream.locked).toBe(false);
  }

  const archive = createCompressedTar(
    [{ name: "payload.bin", size: plain.length, body: new Blob([plain]).stream() }],
    "gzip",
    { compression: { native } },
  );
  const names: string[] = [];
  const scanned = await scanCompressedTar(archive, "gzip", async (entry, body) => {
    names.push(entry.name);
    expect(new Uint8Array(await new Response(ReadableStream.from(body)).arrayBuffer())).toEqual(plain);
  });
  expect(names).toEqual(["payload.bin"]);
  expect(scanned.compression.integrity).toBe("gzip-crc32");

  let closed = 0;
  let cancelled: unknown;
  const watched: Native = {
    ...native,
    createDeflateEncoder(format, limits) {
      const state = open(format, limits);
      return {
        step: state.step.bind(state),
        [Symbol.dispose]() {
          closed++;
          state[Symbol.dispose]();
        },
      };
    },
  };
  const ongoing = new ReadableStream<Uint8Array>({
    pull(output) {
      output.enqueue(plain);
    },
    cancel(reason) {
      cancelled = reason;
    },
  }, { highWaterMark: 0 });
  const writer = compressStream(ongoing, "deflate-raw", { native: watched }).getReader();
  expect((await writer.read()).value?.length).toBeGreaterThan(0);
  const reason = new Error("Stop compressing.");
  await writer.cancel(reason);
  expect(cancelled).toBe(reason);
  expect(closed).toBe(1);
  expect(ongoing.locked).toBe(false);

  const source = new ReadableStream<Uint8Array>({
    start(output) {
      output.enqueue(plain);
      output.close();
    },
  });
  const limited = compressStream(source, "gzip", { native: watched, maxOutputBytes: 24 });
  await expect(new Response(limited).arrayBuffer()).rejects.toMatchObject({ code: "budget-exceeded" });
  expect(closed).toBe(2);
  expect(source.locked).toBe(false);

  using final = open("gzip");
  const first = final.step(plain, 1, true);
  expect(first.status).toBe("output");
  expect(first.read).toBe(0);
  expect(() => final.step(plain, 1)).toThrow("final input span");
  final[Symbol.dispose]();
  expect(() => final.step(new Uint8Array(), 1, true)).toThrow("closed");
}

/** Verify the threaded buffered writer with multiple native batches and an independent inflater. */
export function parallelDeflateEquivalence(
  native: Native & { readonly writeFixedDeflate: DeflateWrite },
): void {
  const parallel = native.writeFixedDeflateParallel;
  if (!parallel) throw new Error("The backend does not expose the native parallel DEFLATE writer.");
  const size = 640 * 1024 + 31;
  const backing = new Uint8Array(size + 10);
  const plain = backing.subarray(5, -5);
  let seed = 0x13579bdf;
  for (let at = 0; at < size; at++) {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    plain[at] = Math.floor(at / 16384) % 3 === 0 ? seed : at % 251;
  }
  const shared = new Uint8Array(new SharedArrayBuffer(size + 2), 1, size);
  shared.set(plain);
  for (
    const [format, decode] of [
      ["deflate-raw", inflateRawSync],
      ["deflate", inflateSync],
      ["gzip", gunzipSync],
    ] as const
  ) {
    const expected = native.writeFixedDeflate(plain, format);
    const packed = parallel(plain, format, 4, expected.byteLength);
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
    expect(digest(packed)).toBe(digest(expected));
    expect(digest(decode(packed, { maxOutputLength: size }))).toBe(digest(plain));
    expect(digest(parallel(shared, format, 2, expected.byteLength))).toBe(digest(expected));
    expect(digest(parallel(plain, format, 1, expected.byteLength))).toBe(digest(expected));
    expect(() => parallel(plain, format, 4, expected.byteLength - 1)).toThrow("admitted");
    expect(() => parallel(plain, format, 4, native.writeFixedDeflate(new Uint8Array(), format).length)).toThrow(
      "admitted",
    );
  }
  expect(parallel(new Uint8Array(), "deflate-raw", 4)).toEqual(Uint8Array.of(3, 0));
  for (const workers of [0, -1, 1.5, Number.NaN, 0x1_0000_0000]) {
    expect(() => parallel(plain, "gzip", workers)).toThrow(RangeError);
  }
}

/** Check the fixed ABI against the exact TypeScript wire and an independent inflater. */
export async function fixedDeflateEquivalence(
  native: Native & { readonly writeFixedDeflate: DeflateWrite },
): Promise<void> {
  const open = native.createFixedDeflateEncoder?.bind(native);
  if (!open) throw new Error("The backend does not expose a fixed DEFLATE encoder.");
  const rows = (await readFile(new URL("fixed-write.tsv", root), "utf8")).trim().split("\n");
  for (const row of rows) {
    const [wrapper, kind, lengthText, writtenText, digest] = row.split(" ");
    const format = wrapper === "gzip" ? "gzip" : wrapper === "zlib" ? "deflate" : "deflate-raw";
    const consume = wrapper === "gzip" ? gunzipSync : wrapper === "zlib" ? inflateSync : inflateRawSync;
    const length = Number(lengthText);
    const size = Number(writtenText);
    let seed = 0x13579bdf;
    const randomByte = () => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return seed & 255;
    };
    const pattern = kind === "long" ? Uint8Array.from({ length: 8193 }, randomByte) : undefined;
    const plain = Uint8Array.from({ length }, (_, index) => {
      if (pattern) return pattern[index % pattern.length]!;
      if (kind === "mixed") return index < 16384 ? 0 : index < 32768 ? randomByte() : index % 7;
      return (index * 31 + 17) % 251;
    });
    const packed = native.writeFixedDeflate(plain, format, size);
    expect(packed.length).toBe(size);
    expect(createHash("sha256").update(packed).digest("hex")).toBe(digest);
    expect(new Uint8Array(consume(packed, { maxOutputLength: Math.max(1, length) }))).toEqual(plain);
    expect(() => native.writeFixedDeflate(plain, format, size - 1)).toThrow("admitted");
    let closed = 0;
    const tracked: Native = {
      ...native,
      createFixedDeflateEncoder(wrapper, limits) {
        const state = open(wrapper, limits);
        return {
          step: state.step.bind(state),
          [Symbol.dispose]() {
            closed++;
            state[Symbol.dispose]();
          },
        };
      },
    };
    const source = new Blob([plain]).stream();
    const stream = compressStream(source, format, {
      native: tracked,
      compressionStrategy: "fixed",
      maxSourceBytes: length,
      maxOutputBytes: size,
      maxChunkBytes: Math.max(length, 1),
      inputChunkBytes: 4093,
      outputChunkBytes: 251,
    });
    expect(new Uint8Array(await new Response(stream).arrayBuffer())).toEqual(packed);
    expect(closed).toBe(1);
    expect(source.locked).toBe(false);
  }

  let closed = 0;
  const tracked: Native = {
    ...native,
    createFixedDeflateEncoder(format, limits) {
      const state = open(format, limits);
      return {
        step: state.step.bind(state),
        [Symbol.dispose]() {
          closed++;
          state[Symbol.dispose]();
        },
      };
    },
  };
  let abandoned: unknown;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(16384));
    },
    cancel(reason) {
      abandoned = reason;
    },
  }, { highWaterMark: 0 });
  const reader = compressStream(source, "deflate-raw", { native: tracked, compressionStrategy: "fixed" }).getReader();
  expect((await reader.read()).done).toBe(false);
  const reason = new Error("Writer cancelled by caller.");
  await reader.cancel(reason);
  expect(abandoned).toBe(reason);
  expect(closed).toBe(1);
  expect(source.locked).toBe(false);
}
