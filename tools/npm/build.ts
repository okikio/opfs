/**
 * Build the npm package directory from the Deno source with dnt: `deno run -A tools/npm/build.ts <version> <out>`.
 *
 * Every subpath in `deno.jsonc` `exports` becomes an entry point, so npm consumers import the same subpaths as JSR
 * consumers. A subpath that names a file, not a module (the Wasm kernels), is copied and added to the exports map.
 * The output directory is emptied first. dnt's own test step is off: `tests/package/verify.ts` checks
 * the packed tarball from a clean consumer instead. The private tools package owns dnt.
 *
 * @module
 */
import { build, emptyDir } from "@deno/dnt";
import { fromFileUrl, join, resolve } from "@std/path";
import { preserveDenoDeclarations } from "./declarations.ts";

interface DenoConfigType {
  readonly exports: Readonly<Record<string, string>>;
}

interface PackageSourceType {
  readonly name: string;
  readonly description?: string;
  readonly license?: string;
  readonly repository?: string | {
    readonly type: string;
    readonly url: string;
    readonly directory?: string;
  };
  readonly homepage?: string;
  readonly bugs?: string | { readonly url?: string; readonly email?: string };
  readonly keywords?: readonly string[];
  readonly engines?: Readonly<Record<string, string>>;
}

/** Native Deno declarations are part of the published leaf API, not a runtime polyfill. */
const DENO_TYPES_VERSION = "2.7.0";

/** Copies every Markdown page and every file under `assets/` folders, keeping the folder layout. */
async function copyDocs(source: string, target: string, assets = false): Promise<void> {
  await Deno.mkdir(target, { recursive: true });
  for await (const entry of Deno.readDir(source)) {
    if (entry.isDirectory) {
      await copyDocs(join(source, entry.name), join(target, entry.name), assets || entry.name === "assets");
    } else if (entry.isFile && (assets || entry.name.endsWith(".md"))) {
      await Deno.copyFile(join(source, entry.name), join(target, entry.name));
    }
  }
}

/**
 * Copies each file export (an export whose path is not a module) into `esm/`, beside the modules, and names it in
 * the package `exports` map. Bundlers and Node.js then resolve `@okikio/opfs/native/opfs.wasm` as JSR does.
 */
async function exportAssets(root: string, output: string, assets: readonly (readonly [string, string])[]) {
  const path = join(output, "package.json");
  const manifest = await readJson<{ exports?: Record<string, unknown> }>(path);
  const exports = manifest.exports ?? {};
  for (const [name, file] of assets) {
    const relative = file.replace(/^\.\//, "");
    const source = join(root, relative);
    const target = join(output, "esm", relative);
    if (name === "./native/shared/opfs.wasm" || name === "./native/shared/opfs-simd.wasm") {
      const variant = name.endsWith("-simd.wasm") ? "simd" : "scalar";
      const memory = `./memory-${variant}.js`;
      await Deno.writeFile(target, linkSharedMemory(await Deno.readFile(source), memory));
      await Deno.writeTextFile(
        join(output, "esm/src/native/shared", memory),
        'import { createSharedMemory } from "./memory.js";\nexport const memory = createSharedMemory();\n',
      );
    } else {
      await Deno.copyFile(source, target);
    }
    exports[name] = `./esm/${relative}`;
  }
  await Deno.writeTextFile(path, JSON.stringify({ ...manifest, exports }, null, 2) + "\n");
}

/** Read a Wasm section extent, which uses an unsigned LEB128 u32. */
function sectionExtent(bytes: Uint8Array, offset: number): { length: number; body: number } {
  let length = 0;
  for (let shift = 0; shift <= 28; shift += 7) {
    const byte = bytes[offset++];
    if (byte === undefined || (shift === 28 && byte > 15)) break;
    length += (byte & 127) * 2 ** shift;
    if (byte < 128) return { length, body: offset };
  }
  throw new TypeError("Invalid Wasm section extent.");
}

/** Link the one memory import to an npm ESM sibling without changing any function or data sections. */
function linkSharedMemory(bytes: Uint8Array<ArrayBuffer>, specifier: string): Uint8Array<ArrayBuffer> {
  const imports = WebAssembly.Module.imports(new WebAssembly.Module(bytes));
  const entry = imports[0];
  if (imports.length !== 1 || entry?.module !== "env" || entry.name !== "memory" || entry.kind !== "memory") {
    throw new TypeError("Expected one env.memory import in the shared Wasm asset.");
  }
  const name = new TextEncoder().encode(specifier);
  // The Wasm header occupies 8 bytes. Section 2 begins with the import count and the first module name.
  for (let at = 8; at < bytes.length;) {
    const id = bytes[at];
    const { length, body } = sectionExtent(bytes, at + 1);
    const end = body + length;
    if (id === 2) {
      const prefix = Uint8Array.of(1, 3, 101, 110, 118); // One import from "env".
      const extent = length + name.length - 3;
      if (extent >= 128 || !prefix.every((byte, index) => bytes[body + index] === byte)) {
        throw new TypeError("Unexpected shared Wasm import section layout.");
      }
      const linked = new Uint8Array(at + 4 + name.length + bytes.length - body - prefix.length);
      linked.set(bytes.subarray(0, at));
      linked.set([id, extent, 1, name.length], at);
      linked.set(name, at + 4);
      linked.set(bytes.subarray(body + prefix.length), at + 4 + name.length);
      return linked;
    }
    at = end;
  }
  throw new TypeError("Missing shared Wasm import section.");
}

/** Reads one JSON object without leaking an inferred filesystem shape into the public package. */
async function readJson<Type>(path: string): Promise<Type> {
  return JSON.parse(await Deno.readTextFile(path)) as Type;
}

/** Converts one Deno export key into the export name expected by dnt. */
function exportName(key: string): string {
  return key === "." ? "." : key;
}

/** Fails when dnt emitted an npm dependency that still requires the JSR compatibility registry. */
async function assertNoJsrDependencies(path: string): Promise<void> {
  const manifest = await readJson<Record<string, unknown>>(path);
  for (
    const field of [
      "dependencies",
      "peerDependencies",
      "optionalDependencies",
    ] as const
  ) {
    const dependencies = manifest[field];
    if (typeof dependencies !== "object" || dependencies === null) continue;
    for (const name of Object.keys(dependencies)) {
      if (name.startsWith("@jsr/")) {
        throw new Error(
          `npm package leaked JSR compatibility dependency '${name}' through ${field}.`,
        );
      }
    }
  }
}

const version = Deno.args[0];
if (version === undefined || version.length === 0) {
  throw new TypeError("Pass the npm package version as the first argument.");
}
const output = resolve(Deno.args[1] ?? ".release/npm/package");
const root = resolve(fromFileUrl(new URL("../..", import.meta.url)));
const denoConfig = await readJson<DenoConfigType>(join(root, "deno.jsonc"));
const source = await readJson<PackageSourceType>(join(root, "package.json"));

/** Export entries that are modules. dnt compiles these. */
const modules = Object.entries(denoConfig.exports).filter(([, path]) => path.endsWith(".ts"));
/** Export entries that are files, such as Wasm modules. The npm build links and copies them beside the ESM. */
const assets = Object.entries(denoConfig.exports).filter(([, path]) => !path.endsWith(".ts"));

await emptyDir(output);
await build({
  cwd: root,
  configFile: join(root, "deno.jsonc"),
  entryPoints: modules.map(([name, path]) => ({
    name: exportName(name),
    path,
  })),
  outDir: output,
  scriptModule: false,
  declaration: "inline",
  declarationMap: false,
  typeCheck: "single",
  // Published declarations include browser storage and modern Web streams as
  // well as server APIs. dnt's older default libs cannot describe that contract.
  compilerOptions: {
    target: "ES2022",
    lib: ["ESNext", "DOM", "DOM.Iterable"],
  },
  test: false,
  skipSourceOutput: true,
  shims: {
    deno: "dev",
  },
  package: {
    name: source.name,
    version,
    ...(source.description === undefined ? {} : { description: source.description }),
    ...(source.license === undefined ? {} : { license: source.license }),
    ...(source.repository === undefined ? {} : { repository: source.repository }),
    ...(source.homepage === undefined ? {} : { homepage: source.homepage }),
    ...(source.bugs === undefined ? {} : { bugs: source.bugs }),
    ...(source.keywords === undefined ? {} : { keywords: [...source.keywords] }),
    sideEffects: false,
    // Official declaration bytes stay outside node_modules/@types, so portable
    // consumers do not automatically load the Deno global namespace.
    dependencies: {
      "deno-types": `npm:@types/deno@${DENO_TYPES_VERSION}`,
    },
    // dnt explicitly includes installed @types packages in its semantic build.
    // This name is build-only; the published leaf references the installed alias.
    devDependencies: {
      "@types/deno": DENO_TYPES_VERSION,
    },
    ...(source.engines === undefined ? {} : { engines: { ...source.engines } }),
  },
  async postBuild() {
    await preserveDenoDeclarations(output);
    await Deno.copyFile(join(root, "README.md"), join(output, "README.md"));
    await Deno.copyFile(join(root, "LICENSE"), join(output, "LICENSE"));
    await Deno.copyFile(
      join(root, "CHANGELOG.md"),
      join(output, "CHANGELOG.md"),
    );
    // File exports, such as the Wasm kernels, ship beside the module that documents them, so
    // `new URL("./opfs.wasm", import.meta.url)` works, and the exports map names them too.
    await exportAssets(root, output, assets);
    // Ship the documents referenced by the installed README, in their folders, with the images they embed.
    await copyDocs(join(root, "docs"), join(output, "docs"));
    await assertNoJsrDependencies(join(output, "package.json"));
  },
});

const packageJson = join(output, "package.json");
await assertNoJsrDependencies(packageJson);
console.log(`Built npm package ${source.name}@${version} at ${output}`);
