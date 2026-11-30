/**
 * Build the Rust kernels and place each artifact where its consumer reads it.
 *
 * - `node tools/native/build.ts wasm` builds `crates/wasm` for `wasm32-unknown-unknown` and writes
 *   `src/native/opfs.wasm`, the module that `@okikio/opfs/native/wasm` documents and that JSR publishes.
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
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const target = join(root, ".tmp", "cargo");

/** The C ABI library's file name on this platform. */
export function libraryName(platform: string = process.platform): string {
  return platform === "win32" ? "opfs.dll" : platform === "darwin" ? "libopfs.dylib" : "libopfs.so";
}

/** The Node-API addon's file name as Cargo writes it on this platform. */
export function addonName(platform: string = process.platform): string {
  return platform === "win32" ? "opfs_node.dll" : platform === "darwin" ? "libopfs_node.dylib" : "libopfs_node.so";
}

if (import.meta.main) {
  const [kind, flag] = process.argv.slice(2);
  if (kind === "wasm") {
    spawn("cargo", ["build", "--locked", "--release", "-p", "opfs-wasm", "--target", "wasm32-unknown-unknown"]);
    const built = join(target, "wasm32-unknown-unknown", "release", "opfs_wasm.wasm");
    const shipped = join(root, "src", "native", "opfs.wasm");
    if (flag === "--check") {
      if (!readFileSync(built).equals(readFileSync(shipped))) {
        throw new Error("src/native/opfs.wasm differs from the crates/wasm build. Run `mise run build:wasm`.");
      }
      console.log("src/native/opfs.wasm matches the crates/wasm build.");
    } else copyFileSync(built, shipped);
  } else if (kind === "native") {
    spawn("cargo", ["build", "--locked", "--profile", "native", "-p", "opfs-node", "-p", "opfs-ffi"]);
    const out = process.env.OPFS_NATIVE_DIR ?? join(root, ".tmp", "native");
    mkdirSync(out, { recursive: true });
    copyFileSync(join(target, "native", addonName()), join(out, "opfs.node"));
    copyFileSync(join(target, "native", libraryName()), join(out, libraryName()));
    console.log(`Wrote opfs.node and ${libraryName()} to ${out}.`);
  } else {
    console.error("Usage: build.ts wasm [--check] | native");
    process.exitCode = 2;
  }
}
