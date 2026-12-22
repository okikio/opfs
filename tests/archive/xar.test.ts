import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { decodeBase64 } from "@std/encoding/base64";
import { deflateSync } from "node:zlib";
import { readFile } from "node:fs/promises";
import { createBlobSource } from "../../src/source.ts";
import type { ByteSource } from "../../src/source.ts";
import type { XarOpenOptionsType } from "../../src/archive/xar/mod.ts";
import { createFormatLedger, openXar } from "../../src/archive/xar/mod.ts";
import fixture from "../fixtures/xar/independent.json" with { type: "json" };
import { expectDetached, expectShared } from "../harness/prototype.ts";
const open = (input: ByteSource, options: XarOpenOptionsType = {}) =>
  openXar(input, { subtle: crypto.subtle, ...options });
const encode = (value: string): Uint8Array => new TextEncoder().encode(value);
const source = (bytes: Uint8Array): ByteSource => createBlobSource(new Blob([new Uint8Array(bytes).buffer]));
const digest = async (bytes: Uint8Array, algorithm = "SHA-256"): Promise<string> =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest(algorithm, new Uint8Array(bytes).buffer)),
    (byte) => byte.toString(16).padStart(2, "0"),
  ).join("");
const file = (extra = "", name = "hello", type = "file", id = "1"): string =>
  `<file id="${id}"><name>${name}</name><type>${type}</type>${extra}</file>`;
const data = (extra = "", size = 3, length = 3, offset = 0, encoding = "application/octet-stream"): string =>
  `<data><offset>${offset}</offset><length>${length}</length><size>${size}</size><encoding style="${encoding}"/>${extra}</data>`;
/** Authored invalid/edge fixtures use native zlib only for framing, never candidate output. */
function authored(files = file(data()), bytes = encode("abc"), extra = ""): Uint8Array {
  const xml = encode(`<?xml version="1.0"?><xar><toc>${extra}${files}</toc></xar>`);
  const packed = deflateSync(xml),
    out = new Uint8Array(28 + packed.length + bytes.length),
    view = new DataView(out.buffer);
  view.setUint32(0, 0x78617221);
  view.setUint16(4, 28);
  view.setUint16(6, 1);
  view.setBigUint64(8, BigInt(packed.length));
  view.setBigUint64(16, BigInt(xml.length));
  out.set(packed, 28);
  out.set(bytes, 28 + packed.length);
  return out;
}
describe("Apple-profile XAR1 bounded heap preview", () => {
  it("reads forward, backward and empty hardlink aliases from native producers", async () => {
    for (
      const [name, alias, text] of [
        ["apple-hardlink.xar", 0, "The hardlink body is stored once.\n"],
        ["libarchive-hardlink.xar", 1, "The hardlink body is stored once.\n"],
        ["apple-empty-hardlink.xar", 0, ""],
      ] as const
    ) {
      const bytes = await readFile(new URL(`../../crates/core/tests/fixtures/xar/${name}`, import.meta.url));
      const archive = await open(source(bytes));
      const original = 1 - alias;
      expect(archive.entries[alias]).toMatchObject({ path: "alias", type: "hardlink", fileId: "2" });
      expect(archive.entries[alias]!.data).toBe(archive.entries[original]!.data);
      const [first, second] = await archive.readBatch([
        { id: alias, offset: 0, length: text.length },
        { id: original, offset: 0, length: text.length },
      ]);
      expect(first).toEqual(second);
      expect(first!.bytes).toEqual(encode(text));
      expect(first!.bytes.buffer).not.toBe(second!.bytes.buffer);
      if (text) {
        expect(first).toMatchObject({ archived: "verified", extracted: "verified" });
      }
    }
  });

  it("uses the original body without inheriting its attributes", async () => {
    const original = file(
      data() + "<ea><name>original</name><offset>3</offset><length>2</length><size>2</size></ea>",
      "original",
      "hardlink",
    ).replace("<type>", '<type link="original">');
    const alias = file(
      "<ea><name>alias</name><offset>5</offset><length>2</length><size>2</size></ea>",
      "alias",
      "hardlink",
      "2",
    ).replace("<type>", '<type link="1">');
    const archive = await open(source(authored(alias + original, encode("abcORAL"))));
    expect(await archive.source(0).read(1, 2)).toEqual(encode("bc"));
    expect((await archive.read(0, { attribute: "alias" })).bytes).toEqual(encode("AL"));
    await expect(archive.read(0, { attribute: "original" })).rejects.toThrow("attribute was not found");
  });

  it("refuses hardlinks with missing, chained or conflicting payload declarations", async () => {
    const link = (name: string, id: string, target: string, extra = "") =>
      file(extra, name, "hardlink", id).replace("<type>", `<type link="${target}">`);
    const alias = link("alias", "2", "1");
    const original = link("original", "1", "original", data());
    for (
      const input of [
        alias,
        alias + file(data()),
        alias + link("cycle", "1", "2"),
        alias + link("self", "1", "1"),
        original + link("alias", "2", "1", data()),
        original + link("alias", "2", "1", "<link>./original</link>"),
        original + link("alias", "2", "01"),
        file("", "unmarked", "hardlink"),
      ]
    ) {
      const bytes = authored(input);
      const heap = 28 + Number(new DataView(bytes.buffer).getBigUint64(8));
      const calls: number[] = [];
      await expect(open({
        size: bytes.length,
        stability: "immutable",
        async read(offset, length) {
          calls.push(offset + length);
          return bytes.slice(offset, offset + length);
        },
      })).rejects.toThrow("hardlink");
      expect(Math.max(...calls)).toBe(heap);
    }
  });

  it("reads an Apple binary attribute without substituting the file body", async () => {
    const bytes = await readFile(
      new URL("../../crates/core/tests/fixtures/xar/apple-zlib-attribute.xar", import.meta.url),
    );
    const archive = await open(source(bytes));
    const entry = archive.entries.find(({ path }) => path === "member")!;
    const attribute = "com.okikio.fixture";
    const [value, body] = await archive.readBatch([
      { id: entry.id, attribute, offset: 0, length: 12 },
      { id: entry.id, offset: 0, length: 5 },
    ]);
    expect(value).toMatchObject({
      bytes: Uint8Array.of(0, 255, 16, 79, 80, 70, 83, 45, 88, 65, 82, 0),
      archived: "verified",
      extracted: "verified",
    });
    expect(body!.bytes).toEqual(encode("the f"));
    await expect(archive.read(entry.id, { attribute: "missing" })).rejects.toThrow("attribute was not found");
    const ea = "<ea><name>fixture</name><offset>0</offset><length>3</length><size>3</size></ea>";
    const ambiguous = await open(source(authored(file(ea + ea))));
    await expect(ambiguous.read(0, { attribute: "fixture" })).rejects.toThrow("Duplicate XAR attribute");
    const raw = await open(source(authored(file(ea))));
    expect(await raw.source(0, { attribute: "fixture" }).read(1, 2)).toEqual(encode("bc"));
  });

  it("preflights portable batches before payload reads and returns independent previews in order", async () => {
    const prefix = await readFile(new URL("../../crates/core/tests/fixtures/xar/sparse-prefix.xar", import.meta.url));
    const member = prefix.length + 2 ** 32 + 123;
    const events: [number, number][] = [];
    const reason = { status: "expired source" };
    const archive = await open({
      size: member + 65553,
      stability: "caller",
      async read(offset, length) {
        events.push([offset, length]);
        if (offset < prefix.length) return prefix.subarray(offset, offset + length);
        if (offset === member + 65536) throw reason;
        return new Uint8Array(length).fill(offset === member + 8 ? 65 : 66);
      },
    });
    const first = { id: 0, offset: 8, length: 4 };
    const second = { id: 0, offset: 4, length: 1 };
    events.length = 0;
    await expect(archive.readBatch([first, second], { maxSourceBytes: 4 })).rejects.toThrow("Aggregate sourceBytes");
    await expect(archive.readBatch([first, { ...second, offset: 65553 }])).rejects.toThrow(RangeError);
    expect(events).toEqual([]);
    const results = await archive.readBatch([first, second, first]);
    expect(results.map(({ bytes }) => bytes)).toEqual([
      Uint8Array.of(65, 65, 65, 65),
      Uint8Array.of(66),
      Uint8Array.of(65, 65, 65, 65),
    ]);
    expect(results[0]!.bytes.buffer).not.toBe(results[2]!.bytes.buffer);
    events.length = 0;
    await expect(archive.readBatch([first, { ...second, offset: 0, length: 65553 }, second])).rejects.toBe(reason);
    expect(events).toEqual([[member + 8, 4], [member, 65536], [member + 65536, 17]]);
  });

  it("matches unmodified native producers and independently checked authored member bytes", async () => {
    expect(fixture.producer).toBe("xar 1.8dev");
    for (const object of fixture.objects) {
      const bytes = decodeBase64(object.base64);
      expect(await digest(bytes)).toBe(object.sha256);
      const archive = await open(source(bytes));
      expect(archive.profile).toBe("apple-v1");
      expect(archive.toc).toEqual({ checksum: object.algorithm, status: "verified" });
      for (const record of fixture.records) {
        const entry = archive.entries.find((entry) => entry.path === record.path)!;
        const result = await archive.read(entry.id);
        expect([...result.bytes]).toEqual([...decodeBase64(record.base64)]);
        expect(result.archived).toBe(entry.data ? "verified" : "not-provided");
        expect(result.extracted).toBe(entry.data ? "verified" : "not-provided");
      }
      expect(object.nativeExtractExact).toBe(true);
      for (const receipt of object.bsdtar) {
        expect(receipt.exact).toBe(object.algorithm === "sha1");
        expect(receipt.exitCode).toBe(object.algorithm === "sha1" ? 0 : 1);
      }
    }
  });
  it("preserves EA extents separately and never treats them as file data", async () => {
    const archive = await open(source(decodeBase64(fixture.objects[0]!.base64)));
    const entry = archive.entries.find((entry) => entry.path === "hello.txt")!;
    expect(entry.data!.size).toBe(20);
    expect(entry.attributes.some((attribute) => attribute.name === "com.apple.provenance")).toBe(true);
    expect(new TextDecoder().decode((await archive.read(entry.id)).bytes)).toBe("authored XAR oracle\n");
  });
  it("keeps archive methods on a shared prototype and fails a detached call", async () => {
    const bytes = decodeBase64(fixture.objects[0]!.base64);
    const first = await open(source(bytes)), second = await open(source(bytes));
    expectShared(first, second, ["read", "source"]);
    const entry = first.entries.find((entry) => entry.path === "hello.txt")!;
    await expectDetached(first.read, entry.id);
    expect(new TextDecoder().decode((await first.read.bind(first)(entry.id)).bytes)).toBe("authored XAR oracle\n");
  });
  it("separates stored selective reads from complete checksum and compressed work", async () => {
    for (const object of fixture.objects.filter((item) => item.algorithm === "sha1")) {
      const archive = await open(source(decodeBase64(object.base64)));
      const entry = archive.entries.find((entry) => entry.path === "nested/data.bin")!;
      const result = await archive.read(entry.id, { offset: 250, length: 9, verify: false });
      expect([...result.bytes]).toEqual([250, 251, 252, 253, 254, 255, 0, 1, 2]);
      expect(result.archived).toBe("pending");
      expect(result.extracted).toBe("pending");
      if (object.compression === "bzip2" || object.compression === "lzma" || object.compression === "xz") {
        expect(result.work.decodedBytes).toBeGreaterThan(768);
      } else expect(result.work.decodedBytes).toBe(object.compression === "none" ? 9 : 768);
      const empty = await archive.read(entry.id, { offset: entry.data!.size, length: 0 });
      expect(empty.archived).toBe("verified");
      expect(empty.work.sourceBytes).toBe(entry.data!.length);
    }
  });
  it("provides stored physical sources with stable captured identity and cumulative budgets", async () => {
    const bytes = authored(), original = source(bytes);
    const mutable = { ...original, identity: "snapshot", read: original.read.bind(original) };
    const archive = await open(mutable);
    mutable.read = async () => {
      throw new Error("mutated");
    };
    mutable.identity = "changed";
    const member = archive.source(0, { maxOutputBytes: 3 });
    expect(JSON.parse(member.identity!)[0]).toBe("snapshot");
    expect([...await member.read(1, 2)]).toEqual([98, 99]);
    await expect(member.read(0, 2)).rejects.toThrow("outputBytes");
    const compressed = await open(
      source(decodeBase64(fixture.objects.find((object) => object.compression === "gzip")!.base64)),
    );
    expect(() => compressed.source(compressed.entries.find((entry) => entry.path === "hello.txt")!.id)).toThrow(
      "stored XAR",
    );
  });
  it("rejects unsupported header dialects before TOC allocation", async () => {
    for (const [field, value] of [[4, 64], [6, 2], [24, 2], [24, 99]]) {
      const bytes = authored();
      const view = new DataView(bytes.buffer);
      if (field === 24) view.setUint32(field!, value!);
      else view.setUint16(field!, value!);
      await expect(open(source(bytes))).rejects.toThrow("supported");
    }
    const bytes = authored();
    new DataView(bytes.buffer).setBigUint64(8, 2n ** 60n);
    await expect(open(source(bytes))).rejects.toThrow("exact JavaScript");
  });
  it("bounds TOC lengths, native decoded output, XML markup and metadata before retention", async () => {
    const bytes = authored();
    let reads = 0;
    const original = source(bytes);
    const counted = {
      ...original,
      read: async (offset: number, length: number) => {
        reads++;
        return await original.read(offset, length);
      },
    };
    await expect(open(counted, { maxTocBytes: 0 })).rejects.toThrow("compressed TOC");
    expect(reads).toBe(1);
    await expect(open(source(bytes), { maxXmlBytes: 0 })).rejects.toThrow("XML bytes");
    await expect(open(source(bytes), { maxXmlTokens: 2 })).rejects.toThrow("XML tokens");
    const xmlSize = Number(new DataView(bytes.buffer).getBigUint64(16));
    await expect(open(source(bytes), { maxMetadataBytes: xmlSize + 260 })).rejects.toThrow("retained metadata");
    expect((await open(source(bytes), { maxMetadataBytes: xmlSize + 261 })).entries.length).toBe(1);
    new DataView(bytes.buffer).setBigUint64(16, 1n);
    await expect(open(source(bytes))).rejects.toThrow();
  });
  it("rejects DTD, entities, namespaces, duplicate authority and nested scalar injection", async () => {
    for (
      const files of [
        file(data() + data()),
        file(data().replace("<offset>0</offset>", "<offset><offset>0</offset></offset>")),
        file(data(), "hello") + file(data(), "other"),
        file(data(), "hello", "file", "2") + file(data(), "hello"),
        file(data() + "<name>other</name>"),
        file(data(), "../escape"),
      ]
    ) {
      await expect(open(source(authored(files)))).rejects.toThrow();
    }
    await expect(open(source(authored(file(data()), encode("abc"), "<!DOCTYPE forbidden>")))).rejects.toThrow("DTD");
    await expect(open(source(authored(file(data()), encode("abc"), "<alien:field xmlns:alien='urn:x'/>")))).rejects
      .toThrow("namespaces");
  });
  it("checks exact heap extents, stored sizes, finite path/entry limits and link refusal", async () => {
    for (
      const body of [
        data("", 3, 4),
        data("", 4, 4),
        data("", 3, 3, 900),
        data("", 3, 3).replace("<offset>0", "<offset>-1"),
      ]
    ) await expect(open(source(authored(file(body))))).rejects.toThrow();
    await expect(open(source(authored()), { maxPathBytes: 4 })).rejects.toThrow("path bytes");
    await expect(open(source(authored()), { maxEntries: 0 })).rejects.toThrow("entries");
    const archive = await open(source(authored(file("", "link", "symlink"))));
    await expect(archive.read(0)).rejects.toThrow("require a regular file or an archive hardlink");
    expect(() => archive.source(0)).toThrow("require a regular file or an archive hardlink");
  });
  it("rejects encrypted, inline and unsupported compressed data profiles without a fallback", async () => {
    await expect(open(source(authored(file(data() + "<encryption>aes</encryption>"))))).rejects.toThrow("Encrypted");
    await expect(open(source(authored(file(data("<content>YWJj</content>")))))).rejects.toThrow("transform");
    const archive = await open(source(authored(file(data("", 3, 3, 0, "application/x-unrecognized")))));
    await expect(archive.read(0)).rejects.toThrow("encoding");
  });
  it("checks BZip2 footer, exact size and codec work before releasing a preview", async () => {
    const fixtureBzip = fixture.objects.find(({ compression }) => compression === "bzip2")!;
    const bytes = decodeBase64(fixtureBzip.base64);
    const index = await open(source(bytes));
    const member = index.entries.find(({ path }) => path === "hello.txt")!;
    const extent = member.data!;
    const packed = bytes.slice(index.heapOffset + extent.offset, index.heapOffset + extent.offset + extent.length);
    const from = async (input: Uint8Array, size = extent.size) =>
      await open(source(authored(file(data("", size, input.length, 0, extent.encoding)), input)));
    const good = await from(packed);
    const range = { offset: 9, length: 7, verify: false };
    expect((await good.read(0, range)).bytes).toEqual(encode("XAR ora"));
    await expect(good.read(0, { ...range, maxDecodedBytes: extent.size })).rejects.toThrow("Decoded byte limit");
    const wrongSize = await from(packed, extent.size + 1);
    await expect(wrongSize.read(0, range)).rejects.toThrow("length disagrees");
    const truncated = await from(packed.slice(0, -1));
    await expect(truncated.read(0, range)).rejects.toThrow(/(truncated|ended)/i);
    const trailing = await from(Uint8Array.of(...packed, 0));
    await expect(trailing.read(0, range)).rejects.toThrow(/(follow|trail)/i);
    const corrupt = packed.slice();
    // The BZh header and block marker occupy 10 bytes before the block CRC.
    corrupt[10] = corrupt[10]! ^ 1;
    const bad = await from(corrupt);
    await expect(bad.read(0, range)).rejects.toThrow("CRC mismatch");
    expect(() => good.source(0)).toThrow("Only stored");
  });

  it("checks LZMA-Alone size, dictionary and exact termination for a preview", async () => {
    const native = fixture.objects.find(({ compression }) => compression === "lzma")!;
    const bytes = decodeBase64(native.base64);
    const index = await open(source(bytes));
    const { data: extent } = index.entries.find(({ path }) => path === "hello.txt")!;
    const packed = bytes.slice(index.heapOffset + extent!.offset, index.heapOffset + extent!.offset + extent!.length);
    const from = async (input: Uint8Array, size = 20) =>
      await open(source(authored(file(data("", size, input.length, 0, "application/x-lzma")), input)));
    const range = { offset: 9, length: 7, verify: false };
    const exact = await from(packed);
    expect((await exact.read(0, range)).bytes).toEqual(encode("XAR ora"));
    await expect(exact.read(0, { ...range, maxDecodedBytes: 20 })).rejects.toThrow("Decoded byte limit");

    const known = packed.slice();
    new DataView(known.buffer).setBigUint64(5, 20n, true);
    expect((await (await from(known)).read(0, range)).bytes).toEqual(encode("XAR ora"));
    await expect((await from(known, 21)).read(0, range)).rejects.toThrow("header size disagrees");
    await expect((await from(packed, 21)).read(0, range)).rejects.toThrow("length disagrees");
    await expect((await from(packed.slice(0, -1))).read(0, range)).rejects.toThrow(/(truncated|ended)/i);
    await expect((await from(Uint8Array.of(...packed, 0))).read(0, range)).rejects.toThrow("trailing bytes");
    new DataView(known.buffer).setUint32(1, (8 << 20) + 1, true);
    await expect((await from(known)).read(0, range)).rejects.toThrow("dictionary limit");
  });

  it("checks every embedded XZ block for both empty and first-block previews", async () => {
    const packed = await readFile(
      new URL("../../crates/core/tests/fixtures/xar/xz-empty-block-crc32.xz", import.meta.url),
    );
    const from = async (payload: Uint8Array, decoded = 0) =>
      await open(source(authored(file(data("", decoded, payload.length, 0, "application/x-xz")), payload)));
    const good = await from(packed);
    expect((await good.read(0, { length: 0, verify: false })).bytes).toHaveLength(0);
    const wrongSize = await from(packed, 1);
    await expect(wrongSize.read(0)).rejects.toThrow("index size disagrees");
    const broken = Uint8Array.from(packed);
    broken[28] = 1; // CRC32 field for the single block with zero decoded bytes.
    const corrupt = await from(broken);
    await expect(corrupt.read(0, { length: 0, verify: false })).rejects.toThrow("block CRC32 mismatch");

    const two = Uint8Array.from(
      await readFile(
        new URL("../../crates/core/tests/fixtures/xar/xz-two-block-sha256.xz", import.meta.url),
      ),
    );
    const preview = { offset: 254, length: 5, verify: false };
    expect((await (await from(two, 768)).read(0, preview)).bytes).toEqual(Uint8Array.of(254, 255, 0, 1, 2));
    // xz --list reports the second block at 308 with width 296 and a 32-byte check.
    two[572] = two[572]! ^ 1;
    await expect((await from(two, 768)).read(0, preview)).rejects.toThrow("block SHA-256 mismatch");
  });

  it("distinguishes digest mismatch, pending, absent and unsupported checksum algorithms", async () => {
    const extra = `<archived-checksum style="sha1">${"00".repeat(20)}</archived-checksum>`;
    const archive = await open(source(authored(file(data(extra)))));
    expect((await archive.read(0, { verify: false })).archived).toBe("pending");
    await expect(archive.read(0)).rejects.toThrow("checksum mismatch");
    const absent = await open(source(authored()));
    expect(absent.toc.status).toBe("not-provided");
    const unknown = await open(
      source(authored(file(data('<extracted-checksum style="unknown">00</extracted-checksum>')))),
    );
    await expect(unknown.read(0)).rejects.toThrow("not supported");
    expect((await unknown.read(0, { verify: false })).extracted).toBe("pending");
  });
  it("detects TOC corruption independently of valid XML and member checksums", async () => {
    const bytes = decodeBase64(fixture.objects[0]!.base64);
    const view = new DataView(bytes.buffer);
    const heap = 28 + Number(view.getBigUint64(8));
    bytes[heap] = bytes[heap]! ^ 1;
    await expect(open(source(bytes))).rejects.toThrow("checksum mismatch");
    expect((await open(source(bytes), { verifyToc: false })).toc.status).toBe("pending");
  });
  it("preflights whole digest work and preserves separate caller aggregate ledgers", async () => {
    const bytes = authored(
      file(data(`<extracted-checksum style="sha1">${await digest(encode("abc"), "SHA-1")}</extracted-checksum>`)),
    );
    const archive = await open(source(bytes), { maxVerifyBytes: 2 });
    await expect(archive.read(0, { length: 1 })).rejects.toThrow("verification bytes");
    expect([...(await archive.read(0, { length: 1, verify: false })).bytes]).toEqual([97]);
    const ledger = createFormatLedger({ maxOutputBytes: 2 });
    const plain = await open(source(authored()));
    await plain.read(0, { length: 2, ledger });
    await expect(plain.read(0, { length: 1, ledger })).rejects.toThrow("outputBytes");
  });
  it("reads a stored-block zlib member beyond 64 KiB and checks its trailer for a small selection", async () => {
    const bytes = Uint8Array.from({ length: 131103 }, (_, index) => (index * 13) % 251);
    const packed = new Uint8Array(deflateSync(bytes, { level: 0 }));
    expect(packed.length).toBeGreaterThan(65536);
    const checksum = `<extracted-checksum style="sha256">${await digest(bytes)}</extracted-checksum>`;
    const files = file(data(checksum, bytes.length, packed.length, 0, "application/x-gzip"));
    const archive = await open(source(authored(files, packed, " ".repeat(70000))));
    const result = await archive.read(0, { offset: 65529, length: 31 });
    expect(result.bytes).toEqual(bytes.slice(65529, 65560));
    expect(result.extracted).toBe("verified");
    expect(result.work.decodedBytes).toBe(bytes.length * 2);
    expect(result.work.outputBytes).toBe(31);

    packed[packed.length - 1] = packed[packed.length - 1]! ^ 1;
    const damaged = await open(source(authored(files, packed)));
    await expect(damaged.read(0, { length: 1, verify: false })).rejects.toBeInstanceOf(Error);
  });

  it("rejects truncated codec frames and preflights decoded member ceilings before member IO", async () => {
    const packed = deflateSync(encode("abc"));
    const truncated = packed.subarray(0, packed.length - 1);
    const archive = await open(
      source(authored(file(data("", 3, truncated.length, 0, "application/x-gzip")), truncated)),
    );
    await expect(archive.read(0, { verify: false })).rejects.toThrow();
    const good = await open(source(authored(file(data("", 3, packed.length, 0, "application/x-gzip")), packed)), {
      maxMemberBytes: 2,
    });
    await expect(good.read(0, { length: 1 })).rejects.toThrow("decoded member");
    await expect(open(source(authored(file(data()).replace("<name>", '<name enctype="base64">'))))).rejects.toThrow(
      "Encoded",
    );
    await expect(open(source(authored(file(data()), encode("abc"), "<heap/>")))).rejects.toThrow("Whole-heap");
  });
  it("requires explicitly supplied crypto only for requested whole checksum verification", async () => {
    const bytes = decodeBase64(fixture.objects[0]!.base64);
    await expect(openXar(source(bytes))).rejects.toThrow("caller-supplied SubtleCrypto");
    const pending = await openXar(source(bytes), { verifyToc: false });
    expect(pending.toc.status).toBe("pending");
    const entry = pending.entries.find((entry) => entry.path === "hello.txt")!;
    await expect(pending.read(entry.id)).rejects.toThrow("caller-supplied SubtleCrypto");
    expect((await pending.read(entry.id, { verify: false })).archived).toBe("pending");
    expect((await openXar(source(authored()))).toc.status).toBe("not-provided");
  });
  it("captures injected digest authority before awaited source callbacks", async () => {
    const bytes = decodeBase64(fixture.objects[0]!.base64);
    const subtle = Object.assign({}, crypto.subtle, { digest: crypto.subtle.digest.bind(crypto.subtle) });
    const archive = await openXar({
      size: bytes.length,
      stability: "immutable",
      async read(offset, length) {
        subtle.digest = async () => {
          throw new Error("changed digest authority");
        };
        return bytes.slice(offset, offset + length);
      },
    }, { subtle });
    expect(archive.toc.status).toBe("verified");
    const entry = archive.entries.find((entry) => entry.path === "hello.txt")!;
    expect((await archive.read(entry.id)).extracted).toBe("verified");
  });
  it("propagates aborts, exact native byte extents and source stability requirements", async () => {
    const bytes = authored(), stable = source(bytes), controller = new AbortController();
    controller.abort(new Error("stop"));
    await expect(open(stable, { signal: controller.signal })).rejects.toThrow("stop");
    await expect(open({ size: bytes.length, read: stable.read.bind(stable) })).rejects.toThrow("stable source");
    const spoof = new Uint8Array(1);
    Object.defineProperty(spoof, "byteLength", { get: () => 28 });
    await expect(open({ size: bytes.length, stability: "caller", read: async () => spoof })).rejects.toThrow(
      "incomplete",
    );
    const openingAbort = new AbortController();
    const capturedArchive = await open(stable, { signal: openingAbort.signal });
    const capturedMember = capturedArchive.source(0);
    openingAbort.abort(new Error("opening stop"));
    await expect(capturedMember.read(0, 1, { signal: new AbortController().signal })).rejects.toThrow("opening stop");
    const archive = await open(stable), member = archive.source(0);
    await expect(member.read(0, 1, { signal: controller.signal })).rejects.toThrow("stop");
    await expect(archive.read(0, { offset: 4, length: 0 })).rejects.toThrow();
  });
});
