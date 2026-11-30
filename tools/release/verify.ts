/** Proves exact public registry releases from owned fresh consumers and caches. @module */
import { join, resolve } from "node:path";
import { consumer, installed, type PackageType, type RegistryType, typecheck, typed } from "./consumer.ts";
import { download, json, record, string } from "./registry.ts";
import { describe, run, runtimes } from "./runtime.ts";

const target = Deno.args[0] ?? "both";
if (Deno.args.length > 1 || !["npm", "jsr", "jsr-npm", "both"].includes(target)) {
  throw new TypeError("Usage: release-consumer.ts npm|jsr|jsr-npm|both");
}
const packages = await members();
const evidence = resolve(
  ".tmp/releases/consumers",
  `${new Date().toISOString().replace(/[:.]/gu, "-")}-${crypto.randomUUID()}`,
);
await Deno.mkdir(evidence, { recursive: true });
const tools = await runtimes(evidence);
await Deno.writeTextFile(join(evidence, "tools.json"), `${JSON.stringify(tools, null, 2)}\n`);
const results: Array<{ registry: RegistryType; status: "pass" | "fail"; error?: string }> = [];
const failures: unknown[] = [];
for (
  const registry
    of (target === "both"
      ? ["npm", "jsr", "jsr-npm"]
      : target === "jsr"
      ? ["jsr", "jsr-npm"]
      : [target]) as RegistryType[]
) {
  let temporary: string | undefined;
  const errors: unknown[] = [];
  try {
    temporary = await Deno.makeTempDir({ prefix: `okikio-registry-${registry}-` });
    const env = {
      DENO_DIR: join(temporary, "deno-cache"),
      npm_config_cache: join(temporary, "npm-cache"),
    };
    await Deno.writeTextFile(join(temporary, "package.json"), '{"private":true,"type":"module"}\n');
    // Generated compatibility packages keep their own @jsr identities. Only that scope
    // uses npm.jsr.io; engine and compiler dependencies still come from npmjs.org.
    await Deno.writeTextFile(join(temporary, ".npmrc"), "@jsr:registry=https://npm.jsr.io\n");
    const archives: string[] = [];
    for (const pkg of packages) {
      const name = installed(pkg.name, registry);
      let metadata: Record<string, unknown>;
      if (registry === "jsr-npm") {
        const packument = await json(`https://npm.jsr.io/${encodeURIComponent(name)}`);
        if (packument.name !== name) throw new Error(`JSR npm package identity differs for ${name}`);
        metadata = record(
          record(packument.versions, "JSR npm versions")[pkg.version],
          `JSR npm exact version ${pkg.version}`,
        );
        await Deno.writeTextFile(
          join(evidence, `jsr-npm-${pkg.name.replace(/[@/]/gu, "-")}-packument.json`),
          `${JSON.stringify(packument, null, 2)}\n`,
        );
      } else {
        metadata = await json(
          registry === "npm"
            ? `https://registry.npmjs.org/${encodeURIComponent(name)}/${pkg.version}`
            : `https://jsr.io/${pkg.name}/${pkg.version}_meta.json`,
        );
      }
      if (registry !== "jsr" && (metadata.name !== name || metadata.version !== pkg.version)) {
        throw new Error(`${registry} identity differs for ${name}@${pkg.version}`);
      }
      // The compatibility packument has no exports field. Its actual installed
      // package.json is checked below by every runtime against the source export map.
      if (registry !== "jsr-npm") {
        const keys = Object.keys(record(metadata.exports, "Registry exports")).sort();
        if (JSON.stringify(keys) !== JSON.stringify(pkg.keys)) {
          throw new Error(
            `${registry} exported subpaths differ for ${pkg.name}@${pkg.version}: expected ${pkg.keys}, received ${keys}`,
          );
        }
      }
      await Deno.writeTextFile(
        join(evidence, `${registry}-${pkg.name.replace(/[@/]/gu, "-")}.json`),
        `${JSON.stringify(metadata, null, 2)}\n`,
      );
      if (registry !== "jsr") {
        const dist = record(metadata.dist, `${registry} dist`);
        const url = new URL(string(dist.tarball, `${registry} tarball`));
        const host = registry === "npm" ? "registry.npmjs.org" : "npm.jsr.io";
        if (url.protocol !== "https:" || url.hostname !== host) {
          throw new Error(`${registry} tarball must come from its public registry ${host}`);
        }
        const integrity = string(dist.integrity, `${registry} integrity`);
        if (!/^sha512-[A-Za-z0-9+/]+={0,2}$/u.test(integrity)) {
          throw new Error(`${registry} archive must declare one SHA-512 integrity digest`);
        }
        const bytes = await download(url.href, 64 * 1024 * 1024);
        const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
        const actual = `sha512-${btoa([...digest].map((value) => String.fromCharCode(value)).join(""))}`;
        if (actual !== integrity) {
          throw new Error(`${registry} archive integrity differs for ${name}@${pkg.version}`);
        }
        const archive = join(temporary, `${pkg.name.replace(/[@/]/gu, "-")}.tgz`);
        await Deno.writeFile(archive, bytes);
        archives.push(archive);
      } else {
        // Registry package metadata, rather than the management API, proves presence.
        const published = await json(`https://jsr.io/${pkg.name}/meta.json`);
        const [scope, name] = pkg.name.slice(1).split("/");
        if (published.scope !== scope || published.name !== name) {
          throw new Error(`JSR package identity differs for ${pkg.name}`);
        }
        record(
          record(published.versions, "JSR published versions")[pkg.version],
          `JSR exact version ${pkg.version}`,
        );
        await Deno.writeTextFile(
          join(evidence, `jsr-${pkg.name.replace(/[@/]/gu, "-")}-package.json`),
          `${JSON.stringify(published, null, 2)}\n`,
        );
      }
    }
    if (registry !== "jsr") {
      await run(
        tools.node.path,
        [
          tools.npm.path,
          "install",
          "--ignore-scripts",
          "--no-audit",
          "--no-fund",
          "--registry=https://registry.npmjs.org",
          "typescript@5.9.3",
          "@types/node@26.0.0",
          ...(!packages.some((pkg) => pkg.name === "@okikio/opfs")
            ? ["oxigraph@0.5.9", "@comunica/query-sparql-rdfjs@5.3.0", "n3@2.1.1"]
            : ["drizzle-orm@0.45.2", "@types/deno@2.7.0"]),
          ...archives,
        ],
        temporary,
        env,
        join(evidence, `${registry}-install.log`),
      );
    }
    await Deno.writeTextFile(join(temporary, "consumer.mjs"), consumer(registry, packages));
    await Deno.writeTextFile(join(evidence, `${registry}-consumer.mjs`), consumer(registry, packages));
    await Deno.writeTextFile(join(temporary, "types.ts"), typed(registry, packages));
    await Deno.writeTextFile(join(evidence, `${registry}-types.ts`), typed(registry, packages));
    // Type and runtime lanes are independent; retain every failure before owned cleanup.
    try {
      if (registry !== "jsr") {
        await Deno.writeTextFile(
          join(temporary, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              noEmit: true,
              target: "ES2023",
              module: "NodeNext",
              moduleResolution: "NodeNext",
              lib: ["ES2023", "DOM", "DOM.Iterable"],
              types: packages.some((pkg) => pkg.name === "@okikio/opfs") ? ["node", "deno"] : ["node"],
              skipLibCheck: false,
            },
            files: ["types.ts"],
          }),
        );
        await Deno.writeTextFile(join(temporary, "typecheck.mjs"), typecheck(registry, packages));
        await Deno.writeTextFile(join(evidence, `${registry}-typecheck.mjs`), typecheck(registry, packages));
        await run(
          tools.node.path,
          ["typecheck.mjs"],
          temporary,
          env,
          join(evidence, `${registry}-types.log`),
        );
      } else {
        await Deno.writeTextFile(
          join(temporary, "type-config.json"),
          JSON.stringify({
            compilerOptions: {
              strict: true,
              lib: ["deno.window", "dom", "dom.iterable", "esnext"],
            },
          }),
        );
        await run(
          Deno.execPath(),
          [
            "check",
            // These exact release identities were reviewed before this immediate
            // post-publication check; preserve the default policy outside this child.
            "--minimum-dependency-age=0",
            "--config",
            "type-config.json",
            "--lock=deno.lock",
            "--node-modules-dir=auto",
            "types.ts",
          ],
          temporary,
          env,
          join(evidence, "jsr-types.log"),
        );
      }
    } catch (error) {
      errors.push(error);
    }
    const runtimes = registry !== "jsr" ? ["node", "deno", "bun"] : ["deno"];
    for (const runtime of runtimes) {
      const command = runtime === "deno" ? tools.deno.path : runtime === "node" ? tools.node.path : tools.bun.path;
      const args = runtime === "deno"
        ? [
          "run",
          ...(registry === "jsr" ? ["--minimum-dependency-age=0"] : []),
          "--no-config",
          "--lock=deno.lock",
          "--node-modules-dir=" + (registry !== "jsr" ? "manual" : "auto"),
          "--allow-read",
          "--allow-write",
          "--allow-env",
          "consumer.mjs",
        ]
        : ["consumer.mjs"];
      try {
        await run(command, args, temporary, env, join(evidence, `${registry}-${runtime}.log`));
      } catch (error) {
        errors.push(error);
      }
    }
  } catch (error) {
    errors.push(error);
  } finally {
    if (temporary !== undefined) {
      for (const file of ["deno.lock", "package-lock.json"]) {
        try {
          await Deno.copyFile(join(temporary, file), join(evidence, `${registry}-${file}`));
        } catch (error) {
          if (!(error instanceof Deno.errors.NotFound)) errors.push(error);
        }
      }
    }
    try {
      if (temporary !== undefined) await Deno.remove(temporary, { recursive: true });
    } catch (error) {
      errors.push(
        new Error(`Could not remove owned registry consumer ${temporary}`, { cause: error }),
      );
    }
  }
  if (errors.length) {
    const failure = errors.length === 1
      ? errors[0]
      : new AggregateError(errors, `${registry} consumer and cleanup failed`);
    failures.push(failure);
    results.push({ registry, status: "fail", error: describe(failure) });
  } else results.push({ registry, status: "pass" });
}
try {
  if (JSON.stringify(await members()) !== JSON.stringify(packages)) {
    throw new Error("Declared package identities changed during registry verification");
  }
  await Deno.writeTextFile(
    join(evidence, "summary.json"),
    `${
      JSON.stringify(
        {
          packages,
          tools,
          results,
          evidence,
          scope: {
            npm: "Node, Deno and Bun installed archive consumers",
            jsr: "Deno exact JSR source consumer",
            "jsr-npm": "Node, Deno and Bun generated @jsr archive consumers",
          },
        },
        null,
        2,
      )
    }\n`,
  );
} catch (error) {
  failures.push(error);
}
console.log(`Registry consumer evidence: ${evidence}`);
if (failures.length) throw new AggregateError(failures, "Exact public registry consumers failed");
console.log(`Exact public ${target} consumers passed`);

/** Discovers current declared package identities without resolving workspace aliases in consumers. */
async function members(): Promise<PackageType[]> {
  const manifest = record(JSON.parse(await Deno.readTextFile("deno.json")), "Root manifest");
  const directories: string[] = [];
  if (typeof manifest.name === "string") directories.push(".");
  else {
    if (!Array.isArray(manifest.workspace)) {
      throw new TypeError("Root manifest needs a package or workspace");
    }
    for (const value of manifest.workspace) {
      const member = string(value, "Workspace member");
      if (member.endsWith("/*")) {
        const parent = member.slice(0, -2);
        for await (const entry of Deno.readDir(parent)) {
          if (entry.isDirectory) directories.push(join(parent, entry.name));
        }
      } else directories.push(member);
    }
  }
  const values: PackageType[] = [];
  for (const directory of directories.sort()) {
    const deno = record(
      JSON.parse(await Deno.readTextFile(join(directory, "deno.json"))),
      "Deno manifest",
    );
    const npm = record(
      JSON.parse(await Deno.readTextFile(join(directory, "package.json"))),
      "npm manifest",
    );
    const name = string(deno.name, "Package name"),
      version = string(deno.version, "Package version");
    if (
      !/^@[a-z0-9-]+\/[a-z0-9-]+$/u.test(name) || !/^\d+\.\d+\.\d+(?:-[\da-z.-]+)?$/iu.test(version)
    ) throw new TypeError("Expected an exact scoped package version");
    if (npm.name !== name || npm.version !== version) {
      throw new Error(`Manifest identities differ in ${directory}`);
    }
    const keys = Object.keys(record(deno.exports, "Deno exports")).sort();
    // Each subpath segment is lowercase words, and an advanced entry's segment starts with `_` (`./archive/tar/_block`).
    if (!keys.includes(".") || keys.some((key) => key !== "." && !/^\.(?:\/_?[a-z0-9][a-z0-9-]*)+$/u.test(key))) {
      throw new TypeError(`Invalid export keys for ${name}`);
    }
    if (
      JSON.stringify(keys) !==
        JSON.stringify(Object.keys(record(npm.exports, "npm exports")).sort())
    ) throw new Error(`Manifest export keys differ in ${directory}`);
    values.push({ name, version, keys });
  }
  if (!values.length) throw new Error("No declared packages found");
  return values;
}
