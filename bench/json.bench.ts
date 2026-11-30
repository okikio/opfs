import { bench, do_not_optimize } from "mitata";
import { parseJson } from "../src/json.ts";
import { report } from "./harness/result.ts";

// Question: what does bounded, duplicate-aware parsing cost against native
// JSON.parse, and against the design it replaced? Seven readers (OCFL, ArFS,
// Arweave, JWE, Cryptomator, restic, Zarr) used to walk the text once with a
// regular expression per character to check limits and keys, then call
// JSON.parse on the same text. `previous` below is that design, kept only as a
// measured baseline; no source module imports it.

/** The replaced two-pass design: a limit and duplicate walk, then JSON.parse. */
function previous(text: string): unknown {
  let at = 0;
  const space = (): void => {
    while (/[ \t\r\n]/.test(text[at] ?? "x")) at++;
  };
  const string = (): string => {
    const start = at++;
    while (at < text.length) {
      const c = text[at++];
      if (c === "\\") {
        at++;
        continue;
      }
      if (c === '"') return JSON.parse(text.slice(start, at));
    }
    throw new TypeError("unterminated");
  };
  const value = (): void => {
    space();
    if (text[at] === "{") {
      at++;
      space();
      const keys = new Set<string>();
      if (text[at] === "}") {
        at++;
        return;
      }
      while (true) {
        space();
        const key = string();
        if (keys.has(key)) throw new TypeError("duplicate");
        keys.add(key);
        space();
        at++;
        value();
        space();
        if (text[at++] === "}") return;
      }
    }
    if (text[at] === "[") {
      at++;
      space();
      if (text[at] === "]") {
        at++;
        return;
      }
      while (true) {
        value();
        space();
        if (text[at++] === "]") return;
      }
    }
    if (text[at] === '"') {
      string();
      return;
    }
    while (at < text.length && !/[ \t\r\n,}\]]/.test(text[at]!)) at++;
  };
  value();
  return JSON.parse(text);
}

/** An OCFL-like inventory: many short keys, hex digests and paths. */
function inventory(files: number): string {
  const manifest: Record<string, string[]> = {};
  for (let i = 0; i < files; i++) manifest[i.toString(16).padStart(128, "0")] = [`v1/content/dir/file-${i}.bin`];
  return JSON.stringify({ id: "urn:example", type: "https://ocfl.io/1.1/spec/#inventory", head: "v1", manifest });
}

const limits = { label: "Bench", number: Number, maxTokens: 10_000_000 } as const;
for (const files of [100, 10_000]) {
  const text = inventory(files);
  const lane = `json/inventory files=${files} text=${text.length}B`;
  // The three lanes must agree before any timing.
  const expected = JSON.stringify(JSON.parse(text));
  if (JSON.stringify(parseJson(text, limits)) !== expected || JSON.stringify(previous(text)) !== expected) {
    throw new Error(`${lane}: lanes disagree.`);
  }
  bench(`${lane} native JSON.parse (no limits, keeps the last duplicate)`, () => {
    do_not_optimize(JSON.parse(text));
  });
  bench(`${lane} previous two-pass reader scan`, () => {
    do_not_optimize(previous(text));
  });
  bench(`${lane} parseJson`, () => {
    do_not_optimize(parseJson(text, limits));
  });
}

await report();
