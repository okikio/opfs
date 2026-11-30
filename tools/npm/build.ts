/**
 * Build the npm package directory from the Deno source with dnt: `deno run -A tools/npm/build.ts <version> <out>`.
 *
 * Every subpath in `deno.json` `exports` becomes an entry point, so npm consumers import the same subpaths as JSR
 * consumers. A subpath that names a file, not a module (the Wasm kernels), is copied and added to the exports map.
 * The output directory is emptied first. dnt's own test step is off: `tests/package/verify.ts` checks
 * the packed tarball from a clean consumer instead. dnt is a dependency of the tools package (`tools/deno.json`),
 * not of the library.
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
  readonly peerDependencies?: Readonly<Record<string, string>>;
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
    await Deno.copyFile(join(root, relative), join(output, "esm", relative));
    exports[name] = `./esm/${relative}`;
  }
  await Deno.writeTextFile(path, JSON.stringify({ ...manifest, exports }, null, 2) + "\n");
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
const denoConfig = await readJson<DenoConfigType>(join(root, "deno.json"));
const source = await readJson<PackageSourceType>(join(root, "package.json"));
const drizzle = source.peerDependencies?.["drizzle-orm"] ?? "^0.45.2";

/** Export entries that are modules. dnt compiles these. */
const modules = Object.entries(denoConfig.exports).filter(([, path]) => path.endsWith(".ts"));
/** Export entries that are files, such as the Wasm module. They are copied as is and added to the exports map. */
const assets = Object.entries(denoConfig.exports).filter(([, path]) => !path.endsWith(".ts"));

await emptyDir(output);
await build({
  cwd: root,
  configFile: join(root, "deno.json"),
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
  mappings: {
    "drizzle-orm": {
      name: "drizzle-orm",
      version: drizzle,
      peerDependency: true,
    },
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
    peerDependencies: {
      "drizzle-orm": drizzle,
    },
    peerDependenciesMeta: {
      "drizzle-orm": { optional: true },
    },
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
