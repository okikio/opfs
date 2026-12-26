/**
 * Build, check and publish the npm packages of the native files: the kernels and SQLite, each as a Node-API addon and as
 * a C ABI library for FFI.
 *
 * npm installs a native addon by platform. `@opfs/native` is a small loader package. It lists one package per
 * target in `optionalDependencies`, and each of those declares its `os`, `cpu` and `libc`, so a package manager
 * installs only the matching binary:
 *
 * ```text
 * @opfs/native                 the loader; picks the package for this process
 *   ├─ index.cjs                        the kernels' addon
 *   ├─ sqlite.cjs                       SQLite's addon
 *   └─ library.cjs                      the paths of both C ABI libraries
 * @opfs/native-linux-x64-gnu   opfs.node, sqlite.node, libopfs.so, libopfs_sqlite.so
 * @opfs/native-<target>        the same for each entry of `targets`
 * ```
 *
 * `loadNative()` in `src/native/load.ts` requires the loader and falls back to the Wasm module, then to TypeScript,
 * when no package matches.
 *
 * Commands, each run on the machine whose files it builds (a CI matrix runs one per platform):
 *
 * - `build [out]` builds the files for this host and writes its platform package and the loader package under `out`
 *   (default `.tmp/native/packages`). A Linux host also builds the musl package in an Alpine container, which needs
 *   Docker. A Windows x64 host also cross-compiles the arm64 package.
 * - `verify [out] [runtime...]` packs both, installs the tarballs into an empty consumer, and loads every file on each
 *   runtime (default `node bun deno`). A Linux host also loads the musl package on Node.js in an Alpine container.
 * - `publish <folder...>` publishes each package folder that npm does not have at this version, platform packages
 *   first and the loader last, so the loader never names a package that is missing.
 * - `reserve` publishes an empty `0.0.0` of each name that npm does not have, with your own npm login
 *   (`--dry-run` shows what it would do). npm accepts a
 *   trusted publisher only for a package that exists, so run this once before the first release.
 *
 * The version is the library version from `deno.jsonc`, so `@okikio/opfs` and its addon release together.
 *
 * @module
 */
import { deepStrictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";
import { copyNative, libraryName, nativeCrates, nativeFiles } from "./build.ts";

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
  readonly libc?: "glibc" | "musl";
}

/** Every target that has a platform package. A new one needs a CI runner that builds it. */
export const targets: readonly TargetType[] = [
  { triple: "x86_64-unknown-linux-gnu", suffix: "linux-x64-gnu", os: "linux", cpu: "x64", libc: "glibc" },
  { triple: "aarch64-unknown-linux-gnu", suffix: "linux-arm64-gnu", os: "linux", cpu: "arm64", libc: "glibc" },
  { triple: "x86_64-unknown-linux-musl", suffix: "linux-x64-musl", os: "linux", cpu: "x64", libc: "musl" },
  { triple: "aarch64-unknown-linux-musl", suffix: "linux-arm64-musl", os: "linux", cpu: "arm64", libc: "musl" },
  { triple: "aarch64-apple-darwin", suffix: "darwin-arm64", os: "darwin", cpu: "arm64" },
  { triple: "x86_64-apple-darwin", suffix: "darwin-x64", os: "darwin", cpu: "x64" },
  { triple: "x86_64-pc-windows-msvc", suffix: "win32-x64-msvc", os: "win32", cpu: "x64" },
  { triple: "aarch64-pc-windows-msvc", suffix: "win32-arm64-msvc", os: "win32", cpu: "arm64" },
];

/** The loader package name. */
export const loader = "@opfs/native";

/** The platform package name of `target`. */
export function packageName(target: TargetType): string {
  return `${loader}-${target.suffix}`;
}

/**
 * The target for a platform, or `undefined` when no platform package matches it. `libc` matters only on Linux; this
 * repository's tools run on glibc.
 */
export function hostTarget(
  platform: string = process.platform,
  arch: string = process.arch,
  libc: "glibc" | "musl" = "glibc",
): TargetType | undefined {
  return targets.find((target) =>
    target.os === platform && target.cpu === arch && (target.libc === undefined || target.libc === libc)
  );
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
    description: `The @okikio/opfs native files for ${target.triple}. Install ${loader}; it selects this package.`,
    ...common(version),
    main: "opfs.node",
    files: Object.keys(nativeFiles(target.os)),
    os: [target.os],
    cpu: [target.cpu],
    ...(target.libc ? { libc: [target.libc] } : {}),
  };
}

/** The loader package manifest. Each platform package is optional, so an install on another platform succeeds. */
export function loaderManifest(version: string): Record<string, unknown> {
  return {
    name: loader,
    description: "Prebuilt @okikio/opfs kernels and SQLite for Node.js, Bun and Deno, for Node-API and FFI.",
    ...common(version),
    main: "index.cjs",
    types: "index.d.cts",
    exports: {
      ".": { types: "./index.d.cts", default: "./index.cjs" },
      "./sqlite": { types: "./sqlite.d.cts", default: "./sqlite.cjs" },
      "./library": { types: "./library.d.cts", default: "./library.cjs" },
    },
    files: Object.keys(loaderFiles()),
    optionalDependencies: Object.fromEntries(targets.map((target) => [packageName(target), version])),
  };
}

/** The name of `target` in the loader, such as `linux-x64-musl`. */
const key = (target: TargetType) => [target.os, target.cpu, ...(target.libc === "musl" ? ["musl"] : [])].join("-");

/**
 * One CommonJS entry of the loader. It is plain text because it ships as written; `require` is the only way a host
 * loads a Node-API module. It names each file literally, so bundlers that trace `require` calls can see them.
 */
function entrySource(value: (target: TargetType) => string): string {
  const cases = targets.map((target) => `  case "${key(target)}":\n    module.exports = ${value(target)};\n    break;`);
  return `"use strict";
// Generated by tools/native/packages.ts. Selects the prebuilt files for this process.
const target = require("./target.cjs");
switch (target) {
${cases.join("\n")}
  default:
    throw new Error(\`${loader} has no prebuilt files for \${target}.\`);
}
`;
}

/**
 * Names the platform of this process. Alpine and other musl systems need their own files. Their `ldd` is a script that
 * says so, and a system without `ldd` has the glibc version in the process report. A runtime without a report, or one
 * that refuses the file, runs on glibc.
 */
const targetSource = `"use strict";
// Generated by tools/native/packages.ts.
function isMusl() {
  if (process.platform !== "linux") return false;
  try {
    return require("node:fs").readFileSync("/usr/bin/ldd", "latin1").includes("musl");
  } catch {
    const header = process.report?.getReport?.()?.header;
    return header !== undefined && header.glibcVersionRuntime === undefined;
  }
}
module.exports = \`\${process.platform}-\${process.arch}\${isMusl() ? "-musl" : ""}\`;
`;

/** Every code file of the loader package. The declarations repeat the contracts of the adapters that take each value. */
export function loaderFiles(): Readonly<Record<string, string>> {
  const file = (target: TargetType, name: string) => `"${packageName(target)}/${name}"`;
  return {
    "target.cjs": targetSource,
    "index.cjs": entrySource((target) => `require(${file(target, "opfs.node")})`),
    "sqlite.cjs": entrySource((target) => `require(${file(target, "sqlite.node")})`),
    "library.cjs": entrySource((target) => {
      const path = (name: string) => `require.resolve(${file(target, libraryName(target.os, name))})`;
      return `{ kernels: ${path("opfs")}, sqlite: ${path("opfs_sqlite")} }`;
    }),
    "index.d.cts": `// Generated by tools/native/packages.ts. The contract is NodeAddon in @okikio/opfs/native/node.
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
};
export = addon;
`,
    "sqlite.d.cts": `// Generated by tools/native/packages.ts. The contract is SqliteAddon in @okikio/opfs/sqlite/node.
declare const addon: {
  readonly ABI_VERSION: number;
  readonly Database: new (path: string, readOnly: boolean) => {
    run(sql: string, parameters: Uint8Array): Uint8Array;
    save(): Uint8Array;
    restore(bytes: Uint8Array): void;
    close(): void;
  };
};
export = addon;
`,
    "library.d.cts": `// Generated by tools/native/packages.ts. Absolute paths for the FFI of a host.
declare const library: {
  /** For createFfiNative() in @okikio/opfs/native/ffi. */
  readonly kernels: string;
  /** For createFfiSqlite() in @okikio/opfs/sqlite/ffi. */
  readonly sqlite: string;
};
export = library;
`,
  };
}

/** The library version, which every addon package uses. */
function version(): string {
  return (JSON.parse(readFileSync(join(root, "deno.jsonc"), "utf8")) as { version: string }).version;
}

/** The Rust and Node.js images for musl. Both have one digest for x64 and arm64. */
const alpine = {
  rust: "rust:1.100-alpine@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32",
  node: "node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33",
};

/** `docker run` arguments that keep this user as the owner of new files and give the container no network. */
function container(folder: string, image: string, ...command: string[]): string[] {
  const user = `${process.getuid!()}:${process.getgid!()}`;
  return ["run", "--rm", "--network=none", `--user=${user}`, `--volume=${folder}:/work`, "--workdir=/work", image]
    .toSpliced(-1, 0, ...(image === alpine.rust ? [`--volume=${cargoRegistry()}:/usr/local/cargo/registry`] : []))
    .concat(command);
}

/** Where Cargo keeps downloaded crates on this machine. */
const cargoRegistry = () => join(process.env.CARGO_HOME ?? join(homedir(), ".cargo"), "registry");

/** Builds the files for `target` and returns the folder where Cargo put them. */
function compile(target: TargetType): string {
  const args = ["build", "--locked", "--profile", "native", ...nativeCrates.flatMap((name) => ["-p", name])];
  if (target.libc === "musl") {
    spawn("cargo", ["fetch", "--locked"]);
    // Rust links musl statically by default, and a static library cannot be an addon. The image has its own toolchain;
    // naming it stops rustup from downloading the one in rust-toolchain.toml.
    const script = "RUSTUP_TOOLCHAIN=$(cd / && rustup toolchain list | head -n 1 | cut -d ' ' -f 1) " +
      `CARGO_ENCODED_RUSTFLAGS=-Ctarget-feature=-crt-static cargo ${args.join(" ")} ` +
      "--offline --target-dir .tmp/cargo/musl";
    spawn("docker", container(root, alpine.rust, "sh", "-c", script));
    return join(root, ".tmp", "cargo", "musl", "native");
  }
  const cross = target.cpu !== process.arch;
  if (cross) spawn("rustup", ["target", "add", target.triple]);
  spawn("cargo", [...args, ...(cross ? ["--target", target.triple] : [])]);
  return join(root, ".tmp", "cargo", ...(cross ? [target.triple] : []), "native");
}

/** The targets that this host builds: its own, and the one that has no runner with this repository's tools. */
function buildTargets(): TargetType[] {
  const own = hostTarget();
  if (!own) throw new Error(`No platform package targets ${process.platform}-${process.arch}.`);
  const second = process.platform === "linux"
    ? hostTarget("linux", process.arch, "musl")
    : process.platform === "win32" && process.arch === "x64"
    ? hostTarget("win32", "arm64")
    : undefined;
  return second ? [own, second] : [own];
}

/** Builds this host's files and writes their platform packages and the loader package under `out`. */
function build(out: string): void {
  const at = version();
  for (const target of buildTargets()) {
    const platform = join(out, target.suffix);
    copyNative(compile(target), platform, target.os);
    writeFileSync(join(platform, "package.json"), JSON.stringify(platformManifest(target, at), null, 2) + "\n");
    console.log(`Wrote ${packageName(target)} ${at} to ${out}.`);
  }
  const shim = join(out, "loader");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "package.json"), JSON.stringify(loaderManifest(at), null, 2) + "\n");
  for (const [name, text] of Object.entries(loaderFiles())) writeFileSync(join(shim, name), text);
  console.log(`Wrote ${loader} ${at} to ${out}.`);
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

/**
 * The check that a consumer runs on each runtime: the loader picks this host's files, CRC-32 is right, SQLite answers,
 * and the libraries load where the runtime has FFI.
 */
const consumerCheck = `import kernels from "${loader}";
import library from "${loader}/library";
import sqlite from "${loader}/sqlite";
const bytes = new TextEncoder().encode("123456789");
if (kernels.ABI_VERSION !== 1) throw new Error("protocol " + kernels.ABI_VERSION);
if (((kernels.crc32(bytes, 0xffffffff) ^ 0xffffffff) >>> 0) !== 0xcbf43926) throw new Error("CRC-32 mismatch");
const database = new sqlite.Database(":memory:", false);
database.run("CREATE TABLE t (a INTEGER) STRICT", new Uint8Array());
if (database.save().length === 0) throw new Error("SQLite saved nothing");
database.close();
const deno = globalThis.Deno;
const ffi = deno ?? process.getBuiltinModule(process.versions.bun ? "bun:ffi" : "node:ffi");
if (ffi) {
  const type = deno ? { parameters: [], result: "u32" } : process.versions.bun
    ? { args: [], returns: "u32" }
    : { arguments: [], return: "uint32" };
  for (const [path, name] of [[library.kernels, "opfs_abi_version"], [library.sqlite, "opfs_sqlite_abi_version"]]) {
    const { symbols, functions = symbols } = ffi.dlopen(path, { [name]: type });
    if (functions[name]() !== 1) throw new Error("Wrong protocol in " + path);
  }
}
console.log("loaded the addons" + (ffi ? " and libraries" : "") + " through ${loader}");
`;

/** Packs the loader and one platform package into an empty consumer, and gives `check` the folder and the tarballs. */
function consume(out: string, target: TargetType, check: (consumer: string, tarballs: string[]) => void): void {
  const consumer = mkdtempSync(join(tmpdir(), "opfs-native-"));
  try {
    const tarballs = [pack(join(out, "loader"), consumer), pack(join(out, target.suffix), consumer)];
    writeFileSync(join(consumer, "package.json"), JSON.stringify({ name: "consumer", private: true, type: "module" }));
    writeFileSync(join(consumer, "check.mjs"), consumerCheck);
    check(consumer, tarballs.map((path) => `./${basename(path)}`));
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}

/** The other platform packages are optional and not published at this version, so npm skips them. */
const installArgs = ["install", "--no-audit", "--no-fund"];

/** How each runtime starts the check. Deno loads a Node-API addon only from a node_modules folder, with FFI access. */
const runtimes: Readonly<Record<string, readonly string[]>> = {
  node: ["check.mjs"],
  bun: ["check.mjs"],
  deno: ["run", "--node-modules-dir=manual", "--allow-read", "--allow-env", "--allow-ffi", "check.mjs"],
};

/** Loads this host's packages from a clean install, on each of `names`. */
function verify(out: string, names: readonly string[]): void {
  const target = hostTarget();
  if (!target) throw new Error(`No platform package targets ${process.platform}-${process.arch}.`);
  consume(out, target, (consumer, tarballs) => {
    spawn(...npmArgs([...installArgs, ...tarballs]), { cwd: consumer });
    for (const name of names) {
      const args = runtimes[name];
      if (!args) throw new TypeError(`Unknown runtime: ${name}.`);
      spawn(name, args, { cwd: consumer });
    }
  });
  const musl = process.platform === "linux" ? hostTarget("linux", process.arch, "musl") : undefined;
  if (musl) {
    // npm refuses a musl package on this host, so it installs in the container too.
    consume(out, musl, (consumer, tarballs) => {
      const npm = ["npm", ...installArgs, "--offline", "--cache=/work/.npm", ...tarballs].join(" ");
      spawn("docker", container(consumer, alpine.node, "sh", "-c", `${npm} && node check.mjs`));
    });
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

/** Creates each missing name on npm, so that its settings can name the publish workflow. */
function reserve(dry: boolean): void {
  for (const name of [loader, ...targets.map(packageName)]) {
    if (isPublished(name, "0.0.0")) {
      console.log(`${name} is on npm.`);
      continue;
    }
    const folder = mkdtempSync(join(tmpdir(), "opfs-reserve-"));
    try {
      const { license, repository } = common("0.0.0");
      const description = `A placeholder. The first release of ${name} replaces it.`;
      writeFileSync(
        join(folder, "package.json"),
        JSON.stringify({ name, version: "0.0.0", description, license, repository }, null, 2) + "\n",
      );
      spawn(...npmArgs(["publish", folder, "--access", "public", ...(dry ? ["--dry-run"] : [])]));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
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
  else if (command === "verify") verify(out, rest.length > 1 ? rest.slice(1) : Object.keys(runtimes));
  else if (command === "publish") publish(rest.flatMap((folder) => packageFolders(resolve(folder))));
  else if (command === "reserve") reserve(rest.includes("--dry-run"));
  else {
    console.error(
      "Usage: packages.ts build [out] | verify [out] [runtime...] | publish <folder...> | reserve [--dry-run]",
    );
    process.exitCode = 2;
  }
}
