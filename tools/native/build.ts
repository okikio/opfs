/**
 * Build the Rust kernels and place each artifact where its consumer reads it.
 *
 * - `node tools/native/build.ts wasm` builds `crates/wasm` for `wasm32-unknown-unknown` and writes
 *   separate scalar and SIMD binaries plus their gzip-compressed embedded payloads.
 * - `node tools/native/build.ts wasm --shared` builds qualification artifacts with imported shared
 *   memory. It uses the pinned nightly and writes only under `.tmp/native/wasm-shared`.
 * - `node tools/native/build.ts wasm --check` builds it again and fails when the checked-in module differs, so a
 *   Rust change cannot ship without its module.
 * - `node tools/native/build.ts native` builds the Node-API addon and the C ABI library with the `native` profile
 *   and copies them to `.tmp/native/` (`opfs.node` and `libopfs.so`, `libopfs.dylib` or `opfs.dll`), where the
 *   `native` test family loads them. It also builds SQLite as
 *   `sqlite.node` and as the library `opfs_sqlite`. `OPFS_NATIVE_DIR` names another folder.
 *
 * Cargo writes to `.tmp/cargo` (`.cargo/config.toml`), and the toolchain comes from `rust-toolchain.toml`.
 *
 * @module
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const target = join(root, ".tmp", "cargo");

/** The file name of a C ABI library on this platform. */
export function libraryName(platform: string = process.platform, name = "opfs"): string {
  return platform === "win32" ? `${name}.dll` : `lib${name}.${platform === "darwin" ? "dylib" : "so"}`;
}

/** The file name of a Node-API addon as Cargo writes it on this platform. */
export function addonName(platform: string = process.platform, name = "opfs_node"): string {
  return libraryName(platform, name);
}

/** The crates of the native build. Each gives one file. */
export const nativeCrates = ["opfs-node", "opfs-ffi", "opfs-sqlite", "opfs-sqlite-node"];

/** The files that the native build ships for `platform`, each with the name that Cargo gave it. */
export function nativeFiles(platform: string = process.platform): Readonly<Record<string, string>> {
  return {
    "opfs.node": addonName(platform),
    "sqlite.node": addonName(platform, "opfs_sqlite_node"),
    [libraryName(platform)]: libraryName(platform),
    [libraryName(platform, "opfs_sqlite")]: libraryName(platform, "opfs_sqlite"),
  };
}

/** Copies the native files from a Cargo output folder into `out`. */
export function copyNative(from: string, out: string, platform: string = process.platform): void {
  mkdirSync(out, { recursive: true });
  for (const [name, built] of Object.entries(nativeFiles(platform))) copyFileSync(join(from, built), join(out, name));
}

if (import.meta.main) {
  // `test:silo` runs both kinds at the same time. When two Cargo commands create this folder together, one can fail
  // with "No such file or directory".
  mkdirSync(target, { recursive: true });
  const [kind, flag] = process.argv.slice(2);
  if (kind === "wasm") {
    const shared = flag === "--shared";
    if (flag && !shared && flag !== "--check") throw new TypeError(`Unknown Wasm build flag: ${flag}`);
    const out = shared ? join(root, ".tmp", "native", "wasm-shared") : join(root, "src", "native");
    mkdirSync(out, { recursive: true });
    const write = (path: string, bytes: Uint8Array) => {
      const shipped = join(out, path);
      if (flag !== "--check") return writeFileSync(shipped, bytes);
      if (!readFileSync(shipped).equals(bytes)) {
        throw new Error(`src/native/${path} differs from the build. Run \`mise run build:wasm\`.`);
      }
    };
    const variants = ["scalar", "simd"] as const;
    const artifacts = variants.map((variant) => {
      const directory = join(target, shared ? `shared-${variant}` : variant);
      const simd = variant === "simd";
      spawn("cargo", [
        ...(shared ? ["+nightly-2026-11-28"] : []),
        "build",
        ...(shared ? ["-Z", "build-std=std,panic_abort"] : []),
        "--locked",
        "--release",
        "-p",
        "opfs-wasm",
        "--target",
        "wasm32-unknown-unknown",
        "--target-dir",
        directory,
      ], {
        env: {
          CARGO_ENCODED_RUSTFLAGS: [
            `-Ctarget-feature=${simd ? "+" : "-"}simd128${shared ? ",+atomics,+bulk-memory,+mutable-globals" : ""}`,
            ...(shared
              ? [
                "-Clink-arg=--shared-memory",
                "-Clink-arg=--import-memory",
                "-Clink-arg=--initial-memory=16777216",
                "-Clink-arg=--export=__stack_pointer",
                "-Clink-arg=--export=__wasm_init_tls",
                "-Clink-arg=--export=__tls_size",
                "-Clink-arg=--export=__tls_align",
              ]
              : []),
            "-Clink-arg=--max-memory=268435456",
            `--remap-path-prefix=${root}=opfs/`,
          ].join("\u001f"),
        },
      });
      const bytes = readFileSync(join(directory, "wasm32-unknown-unknown", "release", "opfs_wasm.wasm"));
      const module = new WebAssembly.Module(bytes);
      const imports = WebAssembly.Module.imports(module);
      if (
        shared
          ? imports.length !== 1 || imports[0]?.module !== "env" || imports[0].name !== "memory" ||
            imports[0].kind !== "memory"
          : imports.length !== 0
      ) {
        throw new Error("Unexpected Wasm imports.");
      }
      const memory = shared ? new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: true }) : undefined;
      const { exports } = new WebAssembly.Instance(module, memory && { env: { memory } });
      const probe = exports.opfs_xz_simd as (() => number) | undefined;
      if (
        shared && (typeof exports.__wasm_init_tls !== "function" ||
          !(exports.__stack_pointer instanceof WebAssembly.Global))
      ) {
        throw new Error("Shared Wasm requires per-instance stack and thread-local initialization.");
      }
      if (
        typeof exports.opfs_xz_read !== "function" || typeof exports.opfs_s3_check !== "function" ||
        probe?.() !== Number(simd)
      ) {
        throw new Error(`Invalid range exports in the ${variant} Wasm build.`);
      }
      const gzip = gzipSync(bytes, { level: 9 });
      gzip[9] = 255; // Make the header independent of the build host OS.
      write(simd ? "opfs-simd.wasm" : "opfs.wasm", bytes);
      const digest = createHash("sha256").update(bytes).digest("hex");
      return { variant, size: bytes.length, digest, raw: bytes.toString("base64"), gzip: gzip.toString("base64") };
    });
    for (const encoding of ["gzip", "raw"] as const) {
      const entries = artifacts.map(({ variant, size, digest, [encoding]: value }) =>
        [
          `  ${variant}: {`,
          `    size: ${size},`,
          `    digest: "${digest}",`,
          `    ${encoding}:`,
          `      "${value}",`,
          "  },",
        ].join("\n")
      );
      write(
        encoding === "gzip" ? "bytes.ts" : "raw-bytes.ts",
        new TextEncoder().encode(
          "// Generated by mise run build:wasm.\n" +
            `export const embedded = {\n${entries.join("\n")}\n} as const;\n`,
        ),
      );
    }
    if (flag === "--check") console.log("Raw and embedded Wasm match both builds.");
  } else if (kind === "native") {
    spawn("cargo", [
      "build",
      "--locked",
      "--profile",
      "native",
      ...nativeCrates.flatMap((name) => ["-p", name]),
    ]);
    const out = process.env.OPFS_NATIVE_DIR ?? join(root, ".tmp", "native");
    copyNative(join(target, "native"), out);
    console.log(`Wrote the native kernels and SQLite to ${out}.`);
  } else {
    console.error("Usage: build.ts wasm [--check | --shared] | native");
    process.exitCode = 2;
  }
}
