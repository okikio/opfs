/**
 * Build the Rust kernels and place each artifact where its consumer reads it.
 *
 * - `node tools/native/build.ts wasm` builds `crates/wasm` for `wasm32-unknown-unknown` and writes
 *   separate scalar and SIMD binaries plus their gzip-compressed embedded payloads.
 * - `node tools/native/build.ts wasm --shared` builds the imported-memory modules under `src/native/shared`
 *   with the pinned nightly. Pass `--shared --check` to compare those artifacts with the build.
 * - `node tools/native/build.ts wasm --check` builds it again and fails when the checked-in module differs, so a
 *   Rust change cannot ship without its module.
 * - `node tools/native/build.ts native` builds the Node-API addon and the C ABI library with the `native` profile
 *   and copies them to `.tmp/native/` (`opfs.node` and `libopfs.so`, `libopfs.dylib` or `opfs.dll`), where the
 *   `native` test family loads them. `OPFS_NATIVE_DIR` names another folder.
 *
 * Cargo writes to `.tmp/cargo` (`.cargo/config.toml`), and the toolchain comes from `rust-toolchain.toml`.
 *
 * @module
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { encodeAscii85 } from "@std/encoding/ascii85";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const target = join(root, ".tmp", "cargo");
const sharedToolchain = "+nightly-2026-11-28";

/** Shared builds compile the standard library and its allocator from host-installed sources. */
function sharedRemaps(): string[] {
  const sysroot = execFileSync("rustc", [sharedToolchain, "--print", "sysroot"], { encoding: "utf8" }).trim();
  const cargo = resolve(process.env.CARGO_HOME ?? join(homedir(), ".cargo"));
  const paths = [
    [sysroot, "rust-toolchain"],
    [cargo, "cargo"],
    [join(cargo, "registry", "src"), "cargo/registry/src"],
  ] as const;
  return paths.flatMap(([path, prefix]) => {
    const sources = existsSync(path) ? new Set([path, realpathSync(path)]) : [path];
    return [...sources].map((source) => `--remap-path-prefix=${source}=${prefix}`);
  });
}

/** The C ABI library's file name on this platform. */
export function libraryName(platform: string = process.platform): string {
  return platform === "win32" ? "opfs.dll" : platform === "darwin" ? "libopfs.dylib" : "libopfs.so";
}

/** The Node-API addon's file name as Cargo writes it on this platform. */
export function addonName(platform: string = process.platform): string {
  return platform === "win32" ? "opfs_node.dll" : platform === "darwin" ? "libopfs_node.dylib" : "libopfs_node.so";
}

if (import.meta.main) {
  const [kind, ...flags] = process.argv.slice(2);
  if (kind === "wasm") {
    const unknown = flags.find((flag) => flag !== "--shared" && flag !== "--check");
    if (unknown) throw new TypeError(`Unknown Wasm build flag: ${unknown}`);
    const shared = flags.includes("--shared");
    const check = flags.includes("--check");
    const out = shared ? join(root, "src", "native", "shared") : join(root, "src", "native");
    mkdirSync(out, { recursive: true });
    const write = (path: string, bytes: Uint8Array) => {
      const shipped = join(out, path);
      if (!check) return writeFileSync(shipped, bytes);
      if (!readFileSync(shipped).equals(bytes)) {
        throw new Error(`src/native/${shared ? "shared/" : ""}${path} differs from the Wasm build.`);
      }
    };
    const remaps = shared ? sharedRemaps() : [];
    const variants = ["scalar", "simd"] as const;
    const artifacts = variants.map((variant) => {
      const directory = join(target, shared ? `shared-${variant}` : variant);
      const simd = variant === "simd";
      spawn("cargo", [
        ...(shared ? [sharedToolchain] : []),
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
            ...remaps,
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
        typeof exports.opfs_binhex_read !== "function" || typeof exports.opfs_lzip_member !== "function" ||
        typeof exports.opfs_lzip_write_member !== "function" ||
        typeof exports.opfs_snappy_chunk !== "function" ||
        typeof exports.opfs_snappy_write_chunk !== "function" ||
        typeof exports.opfs_xar_read !== "function" ||
        typeof exports.opfs_xar_index !== "function" ||
        typeof exports.opfs_xar_batch_header !== "function" ||
        typeof exports.opfs_xar_batch_open !== "function" ||
        typeof exports.opfs_xar_batch_next !== "function" ||
        typeof exports.opfs_xar_batch_offer !== "function" ||
        typeof exports.opfs_xar_batch_result !== "function" ||
        typeof exports.opfs_deflate_write !== "function" ||
        typeof exports.opfs_deflate_write_open !== "function" ||
        typeof exports.opfs_deflate_fixed_open !== "function" ||
        typeof exports.opfs_zlib_dictionary_write_open !== "function" ||
        typeof exports.opfs_deflate_fixed_write !== "function" ||
        typeof exports.opfs_lz4_frame_open !== "function" ||
        typeof exports.opfs_lzo1x_read !== "function" ||
        typeof exports.opfs_lzo1x_write !== "function" ||
        typeof exports.opfs_lz4_legacy_frame_open !== "function" ||
        typeof exports.opfs_lz4_legacy_write_open !== "function" ||
        typeof exports.opfs_lz4_frame_step !== "function" ||
        typeof exports.opfs_lz4_frame_offer !== "function" ||
        typeof exports.opfs_lz4_dictionary !== "function" ||
        typeof exports.opfs_lz4_sequence_open !== "function" ||
        typeof exports.opfs_lz4_sequence_offer !== "function" ||
        typeof exports.opfs_lz4_mixed_sequence_open !== "function" ||
        typeof exports.opfs_lz4_mixed_sequence_offer !== "function" ||
        typeof exports.opfs_bzip_stream_open !== "function" ||
        typeof exports.opfs_bzip_stream_step !== "function" ||
        typeof exports.opfs_bzip_prepare_open !== "function" ||
        typeof exports.opfs_bzip_prepare_block !== "function" ||
        typeof exports.opfs_bzip_write_open !== "function" ||
        typeof exports.opfs_bzip_write_step !== "function" ||
        typeof exports.opfs_bzip_verify_block !== "function" ||
        typeof exports.opfs_lz4_encode_open !== "function" ||
        typeof exports.opfs_lz4_encode_span !== "function" ||
        typeof exports.opfs_lz4_encode_dictionary_span !== "function" ||
        typeof exports.opfs_lz4_encode_history !== "function" ||
        typeof exports.opfs_lz4_encode_dictionary_open !== "function" ||
        typeof exports.opfs_lz4_encode !== "function" ||
        typeof exports.opfs_lz4_legacy_encode !== "function" ||
        typeof exports.opfs_lz4_legacy_encode_span !== "function" ||
        typeof exports.opfs_lz4_write_open !== "function" ||
        typeof exports.opfs_lz4_write_dictionary_open !== "function" ||
        typeof exports.opfs_lz4_write_step !== "function" ||
        typeof exports.opfs_deflate_fixed_prepare !== "function" ||
        typeof exports.opfs_deflate_fixed_dictionary_prepare !== "function" ||
        probe?.() !== Number(simd)
      ) {
        throw new Error(`Invalid range exports in the ${variant} Wasm build.`);
      }
      const gzip = gzipSync(bytes, { level: 9 });
      gzip[9] = 255; // Make the header independent of the build host OS.
      write(simd ? "opfs-simd.wasm" : "opfs.wasm", bytes);
      const digest = createHash("sha256").update(bytes).digest("hex");
      return {
        variant,
        size: bytes.length,
        digest,
        raw: bytes.toString("base64"),
        gzip: gzip.toString("base64"),
        ascii85: encodeAscii85(gzip),
      };
    });
    const files = { gzip: "bytes.ts", raw: "raw-bytes.ts", ascii85: "ascii85-bytes.ts" } as const;
    for (const encoding of ["gzip", "raw", "ascii85"] as const) {
      const entries = artifacts.map(({ variant, size, digest, [encoding]: value }) =>
        [
          `  ${variant}: {`,
          `    size: ${size},`,
          `    digest: "${digest}",`,
          `    ${encoding === "ascii85" ? "gzip" : encoding}:`,
          `      ${JSON.stringify(value)},`,
          "  },",
        ].join("\n")
      );
      write(
        files[encoding],
        new TextEncoder().encode(
          "// Generated by mise run build:wasm.\n" +
            `export const embedded = {\n${entries.join("\n")}\n} as const;\n`,
        ),
      );
    }
    if (check) console.log(`Raw and embedded Wasm match both ${shared ? "shared" : "private"} builds.`);
  } else if (kind === "native") {
    spawn("cargo", ["build", "--locked", "--profile", "native", "-p", "opfs-node", "-p", "opfs-ffi"]);
    const out = process.env.OPFS_NATIVE_DIR ?? join(root, ".tmp", "native");
    mkdirSync(out, { recursive: true });
    copyFileSync(join(target, "native", addonName()), join(out, "opfs.node"));
    copyFileSync(join(target, "native", libraryName()), join(out, libraryName()));
    console.log(`Wrote opfs.node and ${libraryName()} to ${out}.`);
  } else {
    console.error("Usage: build.ts wasm [--shared] [--check] | native");
    process.exitCode = 2;
  }
}
