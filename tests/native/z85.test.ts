import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { decodeZ85, encodeZ85 } from "#src/native/z85.ts";

describe("Z85", () => {
  it("writes the test value of ZeroMQ RFC 32", () => {
    const bytes = new Uint8Array([0x86, 0x4f, 0xd2, 0x6f, 0xb5, 0x59, 0xf7, 0x5b]);
    expect(encodeZ85(bytes)).toBe("HelloWorld");
    expect(decodeZ85("HelloWorld", 8)).toEqual(bytes);
  });

  it("gives back every length, and the largest group", () => {
    for (let length = 0; length < 10; length++) {
      const bytes = new Uint8Array(length).fill(255);
      expect(decodeZ85(encodeZ85(bytes), length)).toEqual(bytes);
    }
  });

  it("refuses text that is cut, has another character, or holds more than four bytes in a group", () => {
    expect(() => decodeZ85("HelloWorl", 8)).toThrow("length");
    for (const other of [" ", '"', "é", "\u2603"]) {
      expect(() => decodeZ85(`Hell${other}World`, 8)).toThrow("character at 4");
    }
    expect(() => decodeZ85("#####", 4)).toThrow("group at 0");
  });
});
