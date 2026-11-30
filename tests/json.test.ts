import { describe, it } from "node:test";
import { expect } from "@std/expect";

import { type JsonFailType, type JsonPathType, parseJson, readFiniteNumber, readSafeInteger } from "../src/json.ts";

/** Wide limits, so that a test checks the grammar and not a budget. */
const open = {
  label: "Test",
  maxString: Number.MAX_SAFE_INTEGER,
  maxScalar: Number.MAX_SAFE_INTEGER,
  number: Number,
  reserved: () => false,
} as const;

/** Small deterministic generator (mulberry32), so a failing seed can be replayed. */
function random(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const alphabet = ["a", "b", "é", "日", "😀", '"', "\\", "\n", "\u0001", "/", " "];

/** Builds a random JSON value with unique keys and at most `depth` levels. */
function value(next: () => number, depth: number): unknown {
  const pick = Math.floor(next() * (depth > 0 ? 7 : 5));
  if (pick === 0) return null;
  if (pick === 1) return next() < 0.5;
  if (pick === 2) return Math.floor((next() - 0.5) * 2 ** 40);
  if (pick === 3) return (next() - 0.5) * 1e6;
  if (pick === 4) {
    return Array.from({ length: Math.floor(next() * 6) }, () => alphabet[Math.floor(next() * alphabet.length)]).join(
      "",
    );
  }
  if (pick === 5) return Array.from({ length: Math.floor(next() * 4) }, () => value(next, depth - 1));
  const object: Record<string, unknown> = {};
  for (let i = Math.floor(next() * 4); i > 0; i--) {
    object[`k${i}${alphabet[Math.floor(next() * 4)]}`] = value(next, depth - 1);
  }
  return object;
}

/** Copies a parsed value to ordinary objects, so `toEqual` compares data and not prototypes. */
function plain(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(plain);
  if (input !== null && typeof input === "object") {
    return Object.fromEntries(Object.entries(input).map(([key, item]) => [key, plain(item)]));
  }
  return input;
}

describe("parseJson", () => {
  it("reads the same value as JSON.parse for 2,000 random documents", () => {
    for (let seed = 1; seed <= 2000; seed++) {
      const next = random(seed);
      const source = value(next, 4);
      // Indent some documents, so that every kind of space appears between tokens.
      const text = JSON.stringify(source, null, seed % 3 === 0 ? "\t" : seed % 3 === 1 ? 2 : undefined);
      expect({ seed, value: plain(parseJson(text, open)) }).toEqual({ seed, value: JSON.parse(text) });
    }
  });

  it("refuses every one-character change that JSON.parse refuses", () => {
    const text = '{"a":[1,true,null,"x\\n"],"b":{"c":-2.5e3}}';
    const replacements = ["", " ", "{", "}", "[", "]", ",", ":", '"', "\\", "x", "0", "-", "\u0001"];
    for (let at = 0; at < text.length; at++) {
      for (const replacement of replacements) {
        const changed = text.slice(0, at) + replacement + text.slice(at + 1);
        let expected = true;
        try {
          JSON.parse(changed);
        } catch {
          expected = false;
        }
        let actual = true;
        try {
          parseJson(changed, open);
        } catch {
          actual = false;
        }
        // A valid change may still repeat a key, which parseJson refuses on purpose.
        if (!(expected && !actual && /"([ab])".*"\1"/.test(changed))) {
          expect({ changed, accepted: actual }).toEqual({ changed, accepted: expected });
        }
      }
    }
  });

  it("refuses repeated keys, even when one spelling uses an escape", () => {
    for (const text of ['{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '[{"x":{"k":1,"k":1}}]']) {
      expect(() => parseJson(text, { ...open, error: (_kind, message) => new TypeError(message) })).toThrow(
        "duplicate decoded key",
      );
    }
  });

  it("builds objects without a prototype and refuses prototype keys by default", () => {
    const value = parseJson('{"a":{"b":1}}', { label: "Test" }) as Record<string, Record<string, unknown>>;
    expect(Object.getPrototypeOf(value)).toBe(null);
    expect(Object.getPrototypeOf(value.a)).toBe(null);
    for (const key of ["__proto__", "constructor", "prototype"]) {
      expect(() => parseJson(`{"${key}":1}`, { label: "Test" })).toThrow(TypeError);
    }
  });

  it("passes the key path to the hooks", () => {
    const numbers: string[] = [];
    const keys: string[] = [];
    parseJson('{"a":[1,{"b":2}],"__proto__":{"__proto__":3}}', {
      label: "Test",
      number(raw, path: JsonPathType) {
        numbers.push(`${path.join(".")}=${raw}`);
        return Number(raw);
      },
      reserved(key, path) {
        keys.push([...path, key].join("."));
        return false;
      },
    });
    expect(numbers).toEqual(["a.0=1", "a.1.b=2", "__proto__.__proto__=3"]);
    expect(keys).toEqual(["a", "a.1.b", "__proto__", "__proto__.__proto__"]);
  });

  it("reports each limit as its own failure kind", () => {
    const kinds: JsonFailType[] = [];
    const limits = (more: object) => ({
      label: "Test",
      error: (kind: JsonFailType, message: string) => {
        kinds.push(kind);
        return new Error(message);
      },
      ...more,
    });
    const cases: [string, object, JsonFailType][] = [
      ["[1,2,3]", { maxLength: 3 }, "length"],
      ["[1,2,3]", { maxTokens: 3 }, "limit"],
      ["[[[]]]", { maxDepth: 1 }, "limit"],
      ['"abcdef"', { maxString: 4 }, "limit"],
      ['"日日"', { maxBytes: 5 }, "limit"],
      ["123456", { maxScalar: 5 }, "limit"],
      ["1.5", {}, "syntax"],
      ['"\\ud800"', { wellFormed: true }, "syntax"],
      ['{"a":1,"a":1}', {}, "duplicate"],
      ['{"constructor":1}', {}, "reserved"],
    ];
    for (const [text, more] of cases) expect(() => parseJson(text, limits(more))).toThrow();
    expect(kinds).toEqual(cases.map((entry) => entry[2]));
  });

  it("keeps the default error types and never quotes the text", () => {
    const secret = "https://bucket.example/object?X-Amz-Signature=deadbeef";
    let caught: unknown;
    try {
      parseJson(`{"url":"${secret}","url":1}`, { label: "S3" });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TypeError);
    expect(String((caught as Error).message)).not.toContain("deadbeef");
    expect(() => parseJson("[]", { label: "S3", maxLength: 1 })).toThrow(RangeError);
  });

  it("allows a lone surrogate unless wellFormed is set", () => {
    expect(parseJson('"\\udc00"', { label: "Test" })).toBe("\udc00");
    expect(() => parseJson('"\\udc00"', { label: "Test", wellFormed: true })).toThrow(TypeError);
  });

  it("counts UTF-8 bytes of the decoded string, not the escapes", () => {
    // Six escape characters decode to one byte.
    expect(parseJson('"\\u0041"', { label: "Test", maxBytes: 1 })).toBe("A");
    // One emoji is two UTF-16 units and four UTF-8 bytes.
    expect(() => parseJson('"😀"', { label: "Test", maxBytes: 3 })).toThrow(TypeError);
    expect(parseJson('"😀"', { label: "Test", maxBytes: 4 })).toBe("😀");
  });
});

describe("number readers", () => {
  it("accepts only exact safe integers", () => {
    expect(readSafeInteger("9007199254740991")).toBe(9007199254740991);
    for (const raw of ["9007199254740992", "-0", "1.0", "1e3", "01"]) expect(readSafeInteger(raw)).toBe(undefined);
  });

  it("accepts finite numbers and refuses inexact integers", () => {
    expect(readFiniteNumber("-0.5")).toBe(-0.5);
    for (const raw of ["1e400", "9007199254740993"]) expect(readFiniteNumber(raw)).toBe(undefined);
  });
});
