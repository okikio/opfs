/** Generate and verify the frozen LZO1X oracles using an independent liblzo2 executable. @module */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { Buffer } from "node:buffer";
import { argv } from "node:process";
import { encodeLzo1x } from "#src/codec/lzo/mod.ts";
import { observe } from "../codec.ts";
import { lzoCases } from "./cases.ts";

const [executable, write] = argv.slice(2);
if (!executable || (write !== undefined && write !== "--write")) {
  throw new TypeError("Usage: node tests/fixtures/lzo/prepare.ts <compiled-oracle> [--write]");
}
const fixtures: Record<string, string> = {};
const rust = new URL("../../../crates/core/tests/fixtures/lzo/", import.meta.url);
if (write) await mkdir(rust, { recursive: true });
for (const [name, { input, mode }] of Object.entries(lzoCases())) {
  const compressed = observe(executable, [mode], input);
  if (compressed.exitCode !== 0) throw new Error(`liblzo2 could not produce ${name}.`);
  const decoded = observe(executable, ["read"], compressed.stdout);
  if (decoded.exitCode !== 0 || !decoded.stdout.equals(Buffer.from(input))) {
    throw new Error(`liblzo2 could not reproduce ${name} plaintext.`);
  }
  fixtures[name] = compressed.stdout.toString("base64");
  const portable = encodeLzo1x(input);
  const written = observe(executable, ["read"], portable);
  if (written.exitCode !== 0 || !written.stdout.equals(Buffer.from(input))) {
    throw new Error(`liblzo2 could not decode OPFS's ${name} block.`);
  }
  for (const [producer, bytes] of [["liblzo2", compressed.stdout], ["portable", portable]] as const) {
    const target = new URL(`${name}-${producer}.lzo`, rust);
    if (write) await writeFile(target, bytes);
    else if (!(await readFile(target)).equals(bytes)) throw new Error(`LZO1X fixture bytes differ for ${name}.`);
  }
}
const text = JSON.stringify(fixtures, null, 2) + "\n";
const target = new URL("liblzo2.json", import.meta.url);
if (write) await writeFile(target, text);
else if (await readFile(target, "utf8") !== text) throw new Error("LZO1X fixture bytes differ.");
