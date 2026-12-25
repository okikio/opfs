/**
 * Build the SQLite engine from `crates/sqlite` in every form that `@okikio/opfs/sqlite` ships.
 *
 * - `node tools/native/sqlite.ts build` writes `sqlite.wasm` and `sqlite-simd.wasm`, the first one as text in `bytes/`
 *   (gzip with Base64, and Brotli with Z85), and `module.js`, the same module as plain JavaScript. It needs `clang` with
 *   a WebAssembly target, and npm for the JavaScript form.
 * - `node tools/native/sqlite.ts check` fails when the source changed after the last build, or when the shipped forms
 *   do not match each other. It also compiles the source again and runs a statement. It does not compare the new bytes
 *   with the shipped ones, because each version of `clang` writes different code.
 *
 * @module
 */
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants, gunzipSync, gzipSync } from "node:zlib";
import { decodeZ85, encodeZ85 } from "../../src/native/z85.ts";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const crate = join(root, "crates", "sqlite");
const engine = join(root, "src", "backend", "sqlite", "engine");

/** What the last build read and wrote. `check` compares it with the source and the shipped files. */
interface BuiltType {
  /** The digest of `crates/sqlite` and its SQLite port. */
  readonly source: string;
  /** The digest of `sqlite.wasm`. */
  readonly scalar: string;
  /** The digest of `sqlite-simd.wasm`. */
  readonly simd: string;
}
const record = join(root, "tools", "native", "sqlite.json");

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
  if (command === "build" && flag === undefined) {
    const bytes = compile();
    const simd = compile(true);
    prove(bytes);
    prove(simd);
    const digest = sha256(bytes);
    const gzip = gzipSync(bytes, { level: 9 });
    gzip[9] = 255; // Make the header independent of the build host OS.
    const brotli = brotliCompressSync(bytes, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: 11,
        [constants.BROTLI_PARAM_LGWIN]: 22,
        [constants.BROTLI_PARAM_SIZE_HINT]: bytes.length,
      },
    });
    writeFileSync(join(engine, "sqlite.wasm"), bytes);
    writeFileSync(join(engine, "sqlite-simd.wasm"), simd);
    const identity = [`  size: ${bytes.length},`, `  digest: "${digest}",`];
    writeFileSync(
      join(engine, "bytes", "gzip.ts"),
      [
        "// Generated by mise run build:sqlite.",
        "/** `sqlite.wasm` as gzip data in Base64 text. */",
        "export const embedded: { readonly size: number; readonly digest: string; readonly gzip: string } = {",
        ...identity,
        "  gzip:",
        `    "${gzip.toString("base64")}",`,
        "};",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(engine, "bytes", "brotli.ts"),
      [
        "// Generated by mise run build:sqlite.",
        "/** `sqlite.wasm` as Brotli data in Z85 text. `packed` is the length of the Brotli data. */",
        "export const embedded: {",
        "  readonly size: number;",
        "  readonly digest: string;",
        "  readonly packed: number;",
        "  readonly brotli: string;",
        "} = {",
        ...identity,
        `  packed: ${brotli.length},`,
        "  brotli:",
        `    "${encodeZ85(brotli)}",`,
        "};",
        "",
      ].join("\n"),
    );
    writeFileSync(join(engine, "module.js"), toScript(bytes, digest));
    const built: BuiltType = { source: sourceDigest(), scalar: digest, simd: sha256(simd) };
    writeFileSync(record, JSON.stringify(built, null, 2) + "\n");
    console.log("Wrote the Wasm modules, their text and module.js.");
  } else if (command === "check" && flag === undefined) {
    const built = JSON.parse(readFileSync(record, "utf8")) as BuiltType;
    const { embedded: gzip } = await import("../../src/backend/sqlite/engine/bytes/gzip.ts");
    const { embedded: brotli } = await import("../../src/backend/sqlite/engine/bytes/brotli.ts");
    const script = readFileSync(join(engine, "module.js"), "utf8");
    const shipped = readFileSync(join(engine, "sqlite.wasm"));
    const simd = readFileSync(join(engine, "sqlite-simd.wasm"));
    if (built.source !== sourceDigest()) {
      throw new Error("crates/sqlite changed after the last build. Run `mise run build:sqlite`.");
    }
    if (
      sha256(shipped) !== built.scalar || sha256(simd) !== built.simd || gzip.digest !== built.scalar ||
      brotli.digest !== built.scalar || !gunzipSync(Buffer.from(gzip.gzip, "base64")).equals(shipped) ||
      !brotliDecompressSync(decodeZ85(brotli.brotli, brotli.packed)).equals(shipped) ||
      !script.includes(`export const digest = "${built.scalar}"`)
    ) throw new Error("The shipped forms of SQLite do not match. Run `mise run build:sqlite`.");
    for (const module of [shipped, simd]) prove(new Uint8Array(module));
    for (const simd of [false, true]) prove(compile(simd));
    console.log("Every form of SQLite matches its source, and the source still builds.");
  } else {
    console.error("Usage: sqlite.ts build | check");
    process.exitCode = 2;
  }
}
