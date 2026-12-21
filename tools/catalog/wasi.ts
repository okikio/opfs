/** Run a Cargo test artifact in the Node WASI Preview 1 host. No runtime filesystem paths are preopened. @module */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { argv } from "node:process";
import { WASI } from "node:wasi";

const [features, filter, crate = "opfs-core"] = argv.slice(2);
assert(features && filter, "Supply Cargo features (or -), a test filter, and optionally a crate");
const build = spawnSync("cargo", [
  "test",
  "--locked",
  "-p",
  crate,
  "--lib",
  ...(features === "-" ? [] : ["--features", features]),
  "--target",
  "wasm32-wasip1",
  "--no-run",
  "--message-format=json",
], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
assert.equal(build.status, 0, build.error?.message ?? "Cargo could not build the WASI tests");

const artifacts = build.stdout.trim().split("\n").map((line) =>
  JSON.parse(line) as { reason: string; profile?: { test: boolean }; executable?: string | null }
).filter((entry) => entry.reason === "compiler-artifact" && entry.profile?.test && entry.executable?.endsWith(".wasm"));
assert.equal(artifacts.length, 1, "Expected exactly one Cargo test artifact");

const wasm = await WebAssembly.compile(await readFile(artifacts[0]!.executable!));
const wasi = new WASI({ version: "preview1", args: [crate, "--test-threads=1", filter], returnOnExit: true });
console.log(`WASI Preview 1 artifact: ${artifacts[0]!.executable}`);
const instance = await WebAssembly.instantiate(wasm, wasi.getImportObject() as WebAssembly.Imports);
assert.equal(wasi.start(instance), 0, "WASI test suite failed");
