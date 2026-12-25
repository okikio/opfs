/**
 * Build the SQLite engine from `crates/sqlite` in every form that `@okikio/opfs/sqlite` ships.
 *
 * - `node tools/native/sqlite.ts build` writes `sqlite.wasm`, its compressed text in `bytes.ts`, and `module.js`, the
 *   same module as plain JavaScript. It needs `clang` with a WebAssembly target, and npm for the JavaScript form.
 * - `node tools/native/sqlite.ts build --simd` writes a SIMD module to `.tmp/native/sqlite-simd.wasm`. The package does
 *   not ship it: SQLite was not faster with it. Pass the file to `createWasmSqlite()` to try your own work.
 * - `node tools/native/sqlite.ts check` fails when the source changed after the last build, or when the shipped forms
 *   do not match each other. It also compiles the source again and runs a statement. It does not compare the new bytes
 *   with the shipped ones, because each version of `clang` writes different code.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const crate = join(root, "crates", "sqlite");
const engine = join(root, "src", "backend", "sqlite", "engine");

/** Exact npm versions that make the JavaScript form. */
const binaryen = "binaryen@134.0.0";
const esbuild = "esbuild@0.28.2";

const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** One identity for the crate's source and the exact SQLite port that it uses. */
function sourceDigest(): string {
  const files = readdirSync(join(crate, "src")).sort().map((name) => join(crate, "src", name));
  const text = [join(crate, "Cargo.toml"), ...files].map((path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n"));
  const port = readFileSync(join(root, "Cargo.lock"), "utf8").replaceAll("\r\n", "\n")
    .split("[[package]]").filter((entry) => /name = "(sqlite-wasm-rs|rsqlite-vfs)"/.test(entry));
  return sha256([...text, ...port].join("\0"));
}

/** Compiles the crate and returns the module. */
function compile(simd = false): Uint8Array<ArrayBuffer> {
  const directory = join(root, ".tmp", "cargo", simd ? "sqlite-simd" : "sqlite");
  spawn("cargo", [
    "build",
    "--locked",
    "--release",
    "-p",
    "opfs-sqlite",
    "--target",
    "wasm32-unknown-unknown",
    "--target-dir",
    directory,
  ], {
    env: {
      // The build for size runs as fast as the build for speed, and it is a third smaller.
      CARGO_PROFILE_RELEASE_OPT_LEVEL: "s",
      ...(simd ? { CFLAGS_wasm32_unknown_unknown: "-msimd128" } : {}),
      CARGO_ENCODED_RUSTFLAGS: [
        `-Ctarget-feature=${simd ? "+" : "-"}simd128`,
        `--remap-path-prefix=${root}=opfs/`,
        `--remap-path-prefix=${process.env.CARGO_HOME ?? join(process.env.HOME ?? "", ".cargo")}=cargo/`,
      ].join("\u001f"),
    },
  });
  return new Uint8Array(readFileSync(join(directory, "wasm32-unknown-unknown", "release", "opfs_sqlite.wasm")));
}

/** Fails when the module needs something from its host, or cannot run a statement. */
function prove(bytes: Uint8Array<ArrayBuffer>): void {
  const module = new WebAssembly.Module(bytes);
  if (WebAssembly.Module.imports(module).length > 0) throw new Error("The SQLite module must import nothing.");
  const { exports } = new WebAssembly.Instance(module);
  const { memory, opfs_sqlite_alloc: alloc, opfs_sqlite_open: open, opfs_sqlite_run: run } = exports as unknown as {
    memory: WebAssembly.Memory;
    opfs_sqlite_alloc(length: number): number;
    opfs_sqlite_open(path: number, length: number, readOnly: number): number;
    opfs_sqlite_run(handle: number, sql: number, length: number, parameters: number, count: number): number;
  };
  const put = (text: string) => {
    const pointer = alloc(text.length);
    new Uint8Array(memory.buffer, pointer, text.length).set(new TextEncoder().encode(text));
    return [pointer, text.length] as const;
  };
  const handle = open(...put(":memory:"), 0);
  if (handle === 0 || run(handle, ...put("CREATE TABLE t (a INTEGER) STRICT"), 0, 0) !== 0) {
    throw new Error("The built module cannot run a statement.");
  }
}

/**
 * Turns the module into one JavaScript file. It must not be TypeScript: `a<b>(c)` compares three values in JavaScript,
 * and it is a call with a type argument in TypeScript.
 */
function toScript(module: Uint8Array, digest: string): string {
  const directory = mkdtempSync(join(tmpdir(), "opfs-sqlite-"));
  try {
    const file = (name: string) => join(directory, name);
    writeFileSync(file("sqlite.wasm"), module);
    const npx = (packageName: string, ...args: string[]) =>
      spawn("npm", ["exec", "--yes", `--package=${packageName}`, "--", ...args]);
    // Old JavaScript engines have no counterpart for these instructions, so replace them before the conversion.
    npx(
      binaryen,
      "wasm-opt",
      file("sqlite.wasm"),
      ...["bulk-memory", "bulk-memory-opt", "multivalue", "mutable-globals", "nontrapping-float-to-int"]
        .map((feature) => `--enable-${feature}`),
      "--enable-reference-types",
      "--enable-sign-ext",
      "--llvm-nontrapping-fptoint-lowering",
      "--signext-lowering",
      "--llvm-memory-copy-fill-lowering",
      "-Oz",
      "-o",
      file("low.wasm"),
    );
    npx(binaryen, "wasm2js", file("low.wasm"), "-Oz", "--enable-mutable-globals", "-o", file("module.js"));
    const source = readFileSync(file("module.js"), "utf8");
    // The converter writes a module with one instance. Make it a function, so that importing it
    // starts nothing and each call owns its memory.
    const body = source.replace(/^export var (\w+) = (.*);$/gm, "exports.$1 = $2;");
    if (/^\s*(import|export)\s/m.test(body)) throw new Error("Unexpected module syntax from wasm2js.");
    writeFileSync(
      file("function.js"),
      `export function instantiate() {\nconst exports = {};\n${body}\nreturn exports;\n}\n`,
    );
    npx(esbuild, "esbuild", file("function.js"), "--minify", "--target=es2020", `--outfile=${file("small.js")}`);
    return [
      "// Generated by mise run build:sqlite.",
      '// @ts-self-types="./module.d.ts"',
      "// deno-fmt-ignore-file",
      "// deno-lint-ignore-file",
      `export const digest = "${digest}";`,
      readFileSync(file("small.js"), "utf8"),
    ].join("\n");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const [command, flag] = process.argv.slice(2);
  if (command === "build" && flag === "--simd") {
    const output = join(root, ".tmp", "native");
    mkdirSync(output, { recursive: true });
    const bytes = compile(true);
    prove(bytes);
    writeFileSync(join(output, "sqlite-simd.wasm"), bytes);
    console.log(`Wrote ${join(output, "sqlite-simd.wasm")}.`);
  } else if (command === "build" && flag === undefined) {
    const bytes = compile();
    prove(bytes);
    const digest = sha256(bytes);
    const gzip = gzipSync(bytes, { level: 9 });
    gzip[9] = 255; // Make the header independent of the build host OS.
    writeFileSync(join(engine, "sqlite.wasm"), bytes);
    writeFileSync(
      join(engine, "bytes.ts"),
      [
        "// Generated by mise run build:sqlite.",
        `/** The digest of crates/sqlite when these files were made. */\nexport const source = "${sourceDigest()}";`,
        "/** `sqlite.wasm` as gzip data in Base64 text. */",
        "export const embedded: { readonly size: number; readonly digest: string; readonly gzip: string } = {",
        `  size: ${bytes.length},`,
        `  digest: "${digest}",`,
        "  gzip:",
        `    "${gzip.toString("base64")}",`,
        "};",
        "",
      ].join("\n"),
    );
    writeFileSync(join(engine, "module.js"), toScript(bytes, digest));
    console.log("Wrote sqlite.wasm, bytes.ts and module.js.");
  } else if (command === "check" && flag === undefined) {
    const { embedded, source } = await import("../../src/backend/sqlite/engine/bytes.ts");
    const script = readFileSync(join(engine, "module.js"), "utf8");
    const shipped = readFileSync(join(engine, "sqlite.wasm"));
    if (source !== sourceDigest()) {
      throw new Error("crates/sqlite changed after the last build. Run `mise run build:sqlite`.");
    }
    if (
      sha256(shipped) !== embedded.digest || !gunzipSync(Buffer.from(embedded.gzip, "base64")).equals(shipped) ||
      !script.includes(`export const digest = "${embedded.digest}"`)
    ) throw new Error("The shipped forms of SQLite do not match. Run `mise run build:sqlite`.");
    prove(new Uint8Array(shipped));
    prove(compile());
    console.log("Every form of SQLite matches its source, and the source still builds.");
  } else {
    console.error("Usage: sqlite.ts build [--simd] | check");
    process.exitCode = 2;
  }
}
