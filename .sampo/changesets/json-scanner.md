---
npm/@okikio/opfs: minor
---

### One bounded JSON parser for every reader

Seven readers had their own copy of a JSON scanner: the OCFL inventory, ArFS metadata, the Arweave transaction envelope,
the JWE protected header, the Cryptomator vault configuration, the restic REST V2 listing and Zarr `.zarray` metadata.
They now all call `parseJson`. Each copy walked the text to check limits and repeated keys, then called `JSON.parse` on
the same text again. `parseJson` reads the text once.

Two hooks and three options let one parser carry each format's rules:

| Option                 | What it does                                                                                                                                       |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `number(raw, path)`    | Converts one number. `path` is the key path, so a format can make the root `size` an exact integer and leave other numbers plain.                  |
| `reserved(key, path)`  | Refuses a key. The default refuses `__proto__`, `constructor` and `prototype`. OCFL allows `__proto__` only as an algorithm label inside `fixity`. |
| `maxBytes`             | Limits the decoded string length in UTF-8 bytes, not in escaped characters.                                                                        |
| `wellFormed`           | Refuses strings with an unpaired surrogate, which have no single UTF-8 form.                                                                       |
| `error(kind, message)` | Builds the error. `kind` is `length`, `limit`, `syntax`, `duplicate` or `reserved`.                                                                |

```ts
import { parseJson, readSafeInteger } from "@okikio/opfs/_json";
import { jsonError } from "@okikio/opfs/format/_error";

const metadata = parseJson('{"name":"a.txt","size":42}', {
  label: "Example metadata",
  maxBytes: 4096,
  // Only the root `size` must be an exact integer.
  number: (raw, path) => path.length === 1 && path[0] === "size" ? readSafeInteger(raw) : Number(raw),
  // Limits become `budget-exceeded`, everything else `invalid-archive`.
  error: jsonError,
});
```

Behavior changes in the seven readers:

- A malformed or repeated-key document is still refused with the same error class and code. The message text is now the
  same in every reader, for example `OCFL inventory JSON has a duplicate decoded key.`
- The parsed objects have a `null` prototype until the reader's schema copies them.
- In a restic listing, a document with more than the entry limit now stops at the token limit, before the whole text is
  read. It still throws `RangeError`.

Speed, measured with `bench/json.bench.ts` on Deno 2.9.8 (x86-64 Linux, one run, mitata average): for a 1.6 MB OCFL-like
inventory with 10,000 files, the replaced two-pass design took 16.0 ms, `parseJson` 5.1 ms and native `JSON.parse` (no
limits, no duplicate check) 3.4 ms. For 16 KB with 100 files: 115 µs, 57 µs and 11 µs.
