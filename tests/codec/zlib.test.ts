import { throws } from "node:assert/strict";
import { describe, it } from "node:test";
import { constants, deflateSync } from "node:zlib";
import { expect } from "@std/expect";
import { readZlib } from "#src/codec/zlib.ts";

describe("bounded portable zlib members", () => {
  const bytes = new TextEncoder().encode("bounded zlib output ".repeat(45));

  it("matches the native producer for stored, fixed and dynamic DEFLATE profiles", () => {
    const mixed = Uint8Array.from({ length: 4096 }, (_, index) => index % 17 === 0 ? index % 251 : index % 83);
    expect(readZlib(deflateSync(bytes, { level: 0 }), bytes.length)).toEqual(bytes);
    expect(readZlib(deflateSync(bytes, { strategy: constants.Z_FIXED }), bytes.length)).toEqual(bytes);
    expect(readZlib(deflateSync(mixed, { level: 9 }), mixed.length)).toEqual(mixed);
    expect(readZlib(deflateSync(new Uint8Array()), 0)).toEqual(new Uint8Array());
  });

  it("rejects unchecked headers, modified trailers, and bytes after the exact member", () => {
    const packed = new Uint8Array(deflateSync(bytes));
    const header = packed.slice();
    header[1] = header[1]! ^ 1;
    expect(() => readZlib(header, bytes.length)).toThrow("header check");
    const trailer = packed.slice();
    trailer[trailer.length - 1] = trailer[trailer.length - 1]! ^ 1;
    expect(() => readZlib(trailer, bytes.length)).toThrow("Adler-32 mismatch");
    const trailing = new Uint8Array(packed.length + 1);
    trailing.set(packed);
    expect(() => readZlib(trailing, bytes.length)).toThrow();
    expect(() => readZlib(packed, bytes.length - 1)).toThrow();
    expect(() => readZlib(packed, 65537)).toThrow("64 KiB");
  });

  it("refuses dictionary or smaller-window profiles and honors cancellation", () => {
    // Node zlib encoded "hi" with a 512-byte window and a preset dictionary, respectively.
    // Keep the wire bytes because some test runtimes ignore these producer settings.
    const narrow = Uint8Array.of(24, 149, 203, 200, 4, 0, 1, 59, 0, 210);
    const dictionary = Uint8Array.of(120, 187, 1, 59, 0, 210, 203, 200, 4, 0, 1, 59, 0, 210);
    throws(() => readZlib(narrow, 2), { code: "unsupported-profile" });
    throws(() => readZlib(dictionary, 2), { code: "unsupported-profile" });
    const reason = new Error("read retired");
    expect(() => readZlib(deflateSync(bytes), bytes.length, AbortSignal.abort(reason))).toThrow(reason);
  });
});
