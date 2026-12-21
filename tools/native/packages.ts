/**
 * Build, check and publish the npm packages of the Node-API addon.
 *
 * npm installs a native addon by platform. `@okikio/opfs-native` is a small loader package. It lists one package per
 * target in `optionalDependencies`, and each of those declares its `os`, `cpu` and `libc`, so a package manager
 * installs only the matching binary:
 *
 * ```text
 * @okikio/opfs-native                 index.cjs picks the package for this process
 *   ├─ @okikio/opfs-native-linux-x64-gnu     opfs.node   (os: linux,  cpu: x64,   libc: glibc)
 *   ├─ @okikio/opfs-native-linux-arm64-gnu   opfs.node   (os: linux,  cpu: arm64, libc: glibc)
 *   ├─ @okikio/opfs-native-darwin-arm64      opfs.node   (os: darwin, cpu: arm64)
 *   ├─ @okikio/opfs-native-darwin-x64        opfs.node   (os: darwin, cpu: x64)
 *   └─ @okikio/opfs-native-win32-x64-msvc    opfs.node   (os: win32,  cpu: x64)
 * ```
 *
 * `loadNative()` in `src/native/load.ts` requires the loader and falls back to the Wasm module, then to TypeScript,
 * when no package matches. musl Linux has no prebuilt addon yet; there the loader fails and `loadNative()` uses Wasm.
 *
 * Commands, each run on the machine whose addon it builds (a CI matrix runs one per target):
 *
 * - `build [out]` builds the addon for this host and writes its platform package and the loader package under
 *   `out` (default `.tmp/native/packages`).
 * - `verify [out]` packs both, installs the tarballs into an empty consumer, and loads the addon on Node.js and Bun.
 * - `publish <folder...>` publishes each package folder that npm does not have at this version, platform packages
 *   first and the loader last, so the loader never names a package that is missing.
 *
 * The version is the library version from `deno.jsonc`, so `@okikio/opfs` and its addon release together.
 *
 * @module
 */
import { deepStrictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** One prebuilt addon target. */
export interface TargetType {
  /** The Rust target triple that builds it. */
  readonly triple: string;
  /** The suffix of its package name. */
  readonly suffix: string;
  /** `process.platform` values that it runs on, as npm's `os` field. */
  readonly os: string;
  /** `process.arch`, as npm's `cpu` field. */
  readonly cpu: string;
  /** npm's `libc` field, for Linux only. */
  readonly libc?: "glibc";
}

/** Every target that has a platform package. A new one needs a CI runner that builds it. */
export const targets: readonly TargetType[] = [
  { triple: "x86_64-unknown-linux-gnu", suffix: "linux-x64-gnu", os: "linux", cpu: "x64", libc: "glibc" },
  { triple: "aarch64-unknown-linux-gnu", suffix: "linux-arm64-gnu", os: "linux", cpu: "arm64", libc: "glibc" },
  { triple: "aarch64-apple-darwin", suffix: "darwin-arm64", os: "darwin", cpu: "arm64" },
  { triple: "x86_64-apple-darwin", suffix: "darwin-x64", os: "darwin", cpu: "x64" },
  { triple: "x86_64-pc-windows-msvc", suffix: "win32-x64-msvc", os: "win32", cpu: "x64" },
];

/** The loader package name. */
export const loader = "@okikio/opfs-native";

/** The platform package name of `target`. */
export function packageName(target: TargetType): string {
  return `${loader}-${target.suffix}`;
}

/** The target for this process, or `undefined` when no platform package matches it. Linux is assumed to be glibc. */
export function hostTarget(platform: string = process.platform, arch: string = process.arch): TargetType | undefined {
  return targets.find((target) => target.os === platform && target.cpu === arch);
}

/** The shared fields of every package manifest. */
function common(version: string) {
  return {
    version,
    license: "MIT",
    repository: { type: "git", url: "git+https://github.com/okikio/opfs.git", directory: "crates/node" },
    engines: { node: ">=22.18.0" },
  };
}

/** The platform package manifest of `target`. */
export function platformManifest(target: TargetType, version: string): Record<string, unknown> {
  return {
    name: packageName(target),
    description: `The @okikio/opfs Node-API addon for ${target.triple}. Install ${loader}; it selects this package.`,
    ...common(version),
    main: "opfs.node",
    files: ["opfs.node"],
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc ? { libc: [target.libc] } : {}),
  };
}

/** The loader package manifest. Each platform package is optional, so an install on another platform succeeds. */
export function loaderManifest(version: string): Record<string, unknown> {
  return {
    name: loader,
    description: "The @okikio/opfs checksum and digest kernels as a prebuilt Node-API addon for Node.js, Bun and Deno.",
    ...common(version),
    main: "index.cjs",
    types: "index.d.cts",
    exports: { ".": { types: "./index.d.cts", default: "./index.cjs" } },
    files: ["index.cjs", "index.d.cts"],
    optionalDependencies: Object.fromEntries(targets.map((target) => [packageName(target), version])),
  };
}

/**
 * The loader's CommonJS entry. It is plain text because it ships as written; `require` is the only way a host loads
 * a Node-API module. It names each package literally, so bundlers that trace `require` calls can see them.
 */
export function loaderSource(): string {
  const cases = targets.map((target) =>
    `    case "${target.os}-${target.cpu}":\n      return require("${packageName(target)}");`
  ).join("\n");
  return `"use strict";
// Generated by tools/native/packages.ts. Selects the prebuilt addon for this process.
function load() {
  switch (\`\${process.platform}-\${process.arch}\`) {
${cases}
    default:
      throw new Error(\`${loader} has no prebuilt addon for \${process.platform}-\${process.arch}.\`);
  }
}
module.exports = load();
`;
}

/** The loader's declarations: the same contract as `NodeAddon` in `src/native/node.ts`. */
export function loaderTypes(): string {
  return `// Generated by tools/native/packages.ts. The contract is NodeAddon in @okikio/opfs/native/node.
interface Checksum {
  reset(): void;
  update(bytes: Uint8Array): void;
}
declare const addon: {
  readonly ABI_VERSION: number;
  crc32(bytes: Uint8Array, state: number): number;
  readonly Crc64: new () => Checksum & { hex(): string };
  readonly Sha256: new () => Checksum & { digest(): Uint8Array };
  readonly Xxh32: new () => Checksum & { digest(): number };
  lz4Measure(block: Uint8Array, history: number, maximum: number): number;
  lz4Decode(block: Uint8Array, history: Uint8Array, length: number): Uint8Array;
  readonly Bzip: new (blockBytes: number) => {
    start(alphabet: Uint8Array, selectors: Uint8Array, lengths: Uint8Array, trees: number, origin: number): boolean;
    run(op: number, window: Uint8Array, bit: number, numbers: Float64Array, outLength: number): Float64Array;
    output(): Uint8Array;
  };
  readonly Lzma: new (dictionary: number) => {
    call(op: number, window: Uint8Array, numbers: Float64Array, outLength: number): Float64Array;
    output(): Uint8Array;
  };
  deflateFixedWrite(source: Uint8Array, format: number, capacity: number): Uint8Array;
  deflateFixedWriteParallel(
    source: ArrayBuffer, offset: number, length: number, format: number, capacity: number, workers: number,
  ): Uint8Array;
};
export = addon;
`;
}

/** The library version, which every addon package uses. */
function version(): string {
  return (JSON.parse(readFileSync(join(root, "deno.jsonc"), "utf8")) as { version: string }).version;
}

/** Builds this host's addon and writes its platform package and the loader package under `out`. */
function build(out: string): void {
  const target = hostTarget();
  if (!target) throw new Error(`No platform package targets ${process.platform}-${process.arch}.`);
  const native = join(out, ".addon");
  spawn("node", [join(root, "tools", "native", "build.ts"), "native"], { env: { OPFS_NATIVE_DIR: native } });
  const at = version();
  const platform = join(out, target.suffix);
  mkdirSync(platform, { recursive: true });
  copyFileSync(join(native, "opfs.node"), join(platform, "opfs.node"));
  writeFileSync(join(platform, "package.json"), JSON.stringify(platformManifest(target, at), null, 2) + "\n");
  const shim = join(out, "loader");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "package.json"), JSON.stringify(loaderManifest(at), null, 2) + "\n");
  writeFileSync(join(shim, "index.cjs"), loaderSource());
  writeFileSync(join(shim, "index.d.cts"), loaderTypes());
  rmSync(native, { recursive: true, force: true });
  console.log(`Wrote ${packageName(target)} and ${loader} ${at} to ${out}.`);
}

/**
 * The npm command line as `node npm-cli.js`. Windows ships npm as `npm.cmd`, which Node.js starts only through a
 * shell; running its script with this Node.js avoids the shell and its argument quoting on every platform.
 */
function npm(): [string, string] {
  const bin = dirname(process.execPath);
  const candidates = [
    join(bin, "node_modules", "npm", "bin", "npm-cli.js"),
    join(bin, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const cli = candidates.find((path) => existsSync(path));
  if (!cli) throw new Error(`npm is not installed beside ${process.execPath}.`);
  return [process.execPath, cli];
}

/** `spawn()` arguments that run npm with `args`. */
function npmArgs(args: readonly string[]): [string, string[]] {
  const [node, cli] = npm();
  return [node, [cli, ...args]];
}

/** Packs a package folder into `into` and returns the tarball path. */
function pack(folder: string, into: string): string {
  const [node, cli] = npm();
  const packed = spawnSync(node, [cli, "pack", folder, "--pack-destination", into, "--silent"], { encoding: "utf8" });
  const name = packed.stdout.trim().split("\n").at(-1);
  if (packed.status !== 0 || !name) throw new Error(`npm pack ${folder} failed: ${packed.stderr}`);
  return join(into, name);
}

/** Verify the installed loader, checksum and bounded threaded writer from an external consumer. */
const consumerCheck = `import { deepStrictEqual } from "node:assert/strict";
import { gunzipSync } from "node:zlib";
import addon from "${loader}";
const bytes = new TextEncoder().encode("123456789");
if (addon.ABI_VERSION !== 1) throw new Error("protocol " + addon.ABI_VERSION);
if (((addon.crc32(bytes, 0xffffffff) ^ 0xffffffff) >>> 0) !== 0xcbf43926) throw new Error("CRC-32 mismatch");
const source = Uint8Array.from({ length: 512 * 1024 }, (_, index) => index % 251);
const expected = addon.deflateFixedWrite(source, 2, source.byteLength);
const gzip = addon.deflateFixedWriteParallel(source.buffer, 0, source.byteLength, 2, expected.byteLength, 4);
deepStrictEqual(gzip, expected);
deepStrictEqual(new Uint8Array(gunzipSync(gzip, { maxOutputLength: source.byteLength })), source);
console.log("verified the checksum and threaded writer through ${loader}");
`;

/** Installs the packed loader and this host's platform package into an empty consumer and loads them. */
function verify(out: string): void {
  const target = hostTarget();
  if (!target) throw new Error(`No platform package targets ${process.platform}-${process.arch}.`);
  const consumer = mkdtempSync(join(tmpdir(), "opfs-native-"));
  try {
    const tarballs = [pack(join(out, "loader"), consumer), pack(join(out, target.suffix), consumer)];
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
    writeFileSync(join(consumer, "check.mjs"), consumerCheck);
    // The other platform packages are optional and not published at this version, so npm skips them.
    const [node, cli] = npm();
    spawn(node, [cli, "install", "--no-audit", "--no-fund", ...tarballs], { cwd: consumer });
    spawn("node", ["check.mjs"], { cwd: consumer });
    spawn("bun", ["check.mjs"], { cwd: consumer });
    // Deno loads a Node-API addon only from a node_modules folder, with FFI access.
    spawn("deno", ["run", "--node-modules-dir=manual", "--allow-read", "--allow-env", "--allow-ffi", "check.mjs"], {
      cwd: consumer,
    });
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}

/** True when npm has this exact version of `name`. */
function isPublished(name: string, at: string): boolean {
  const [node, cli] = npm();
  const result = spawnSync(node, [cli, "view", `${name}@${at}`, "version", "--registry=https://registry.npmjs.org/"], {
    encoding: "utf8",
  });
  return result.status === 0 && result.stdout.trim() === at;
}

/** Publishes package folders: every platform package first, then the loader. Skips versions npm already has. */
function publish(folders: readonly string[]): void {
  const at = version();
  const expected = new Map(targets.map((target) => [packageName(target), platformManifest(target, at)]));
  expected.set(loader, loaderManifest(at));
  const packages = new Map<string, string>();
  for (const folder of folders) {
    const manifest = JSON.parse(readFileSync(join(folder, "package.json"), "utf8")) as { name: string };
    const metadata = expected.get(manifest.name);
    if (metadata === undefined) throw new Error(`Unexpected addon package: ${manifest.name}.`);
    deepStrictEqual(manifest, metadata, `Addon manifest does not match this release: ${manifest.name}.`);
    // Each runner uploads an identical loader manifest. Publish it once after the platform packages.
    packages.set(manifest.name, folder);
  }
  for (const name of expected.keys()) {
    if (!packages.has(name)) throw new Error(`The ${name} build is missing.`);
  }
  const tag = at.split("+")[0]?.includes("-") ? "beta" : "latest";
  for (const name of expected.keys()) {
    if (isPublished(name, at)) console.log(`${name}@${at} is on npm.`);
    else spawn(...npmArgs(["publish", packages.get(name)!, "--provenance", "--access", "public", "--tag", tag]));
  }
}

/** Every package folder under `folder`, one level down. */
function packageFolders(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) =>
    join(folder, entry.name)
  ).filter((path) => {
    try {
      return readFileSync(join(path, "package.json")).length > 0;
    } catch {
      return false;
    }
  });
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  const out = resolve(rest[0] ?? join(root, ".tmp", "native", "packages"));
  if (command === "build") build(out);
  else if (command === "verify") verify(out);
  else if (command === "publish") publish(rest.flatMap((folder) => packageFolders(resolve(folder))));
  else {
    console.error("Usage: packages.ts build [out] | verify [out] | publish <folder...>");
    process.exitCode = 2;
  }
}
