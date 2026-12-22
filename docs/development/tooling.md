# Run checks, tests and benchmarks

Every repository command is a mise task. `mise run <family>:<kind>` runs the same program locally and in CI, so a
failure in a pull request can be reproduced with the command shown in its log. Mise installs the pinned Deno, Node.js
and Bun from `mise.toml`; check tools such as `gitleaks` download the first time their task runs.

```sh
mise install --locked   # the pinned runtimes and skills
mise skills sync        # link the shared guidance for this checkout
mise run prepare:deps   # the frozen dependency graph from deno.lock (`deno ci`)
mise run check          # every check
mise run test           # the discovered suite on Deno, Node.js and Bun
```

## Pinned tools

`mise.toml` names each tool's exact version. `mise.lock` records, for every platform CI and contributors use, the
download URL and SHA-256 of that version, so an install fetches the same bytes everywhere. `locked = true` in
`mise.toml` makes `mise install` refuse a tool the lock does not cover. A version change in `mise.toml` therefore fails
in CI until the lock is refreshed in the same pull request:

```sh
mise lock --platform linux-x64,linux-arm64,macos-arm64,macos-x64,windows-x64
mise lock --dry-run --platform linux-x64,linux-arm64,macos-arm64,macos-x64,windows-x64   # what would change
```

`mise lock` reads checksums from release metadata without downloading every platform's file. The platform you run on is
checked when `mise install` downloads it; the others are checked the first time a runner on that platform installs them.

## Task files

Task files live in `.mise/tasks/<family>/<kind>.sh`. Each one selects a program under its capability in `tools/`, so
`check:types` runs `tools/check/types.ts` and `ci:plan` runs `tools/ci/plan.ts`. `mise tasks` lists every task with its
description.

```text
tools/
  check/     types, exports, commits, examples, security   (check:* tasks with a program of their own)
  test/      suite, discover, netlify, ecosystems, linux, command, attest, container/ (staging, tree, archive, catalog, verify)
  bench/     local                                    (bench:local)
  ci/        plan, lane, result, stack, evidence, act (ci:plan, ci:lane, ci:result, ci:evidence, ci:act)
  release/   plan, version, propose, publish, verify, tag, manifest, sampo
  fixtures/  store, publish                           (prepare:fixtures, check:fixtures, build:fixtures, release:fixtures)
  npm/       build, pack                              (build:npm, check:package)
  schema/    types, compiler                          (build:schema, check:schema)
  security/  secrets and native Git scan verification (check:secrets, test:secrets)
  spawn.ts   runs one child program from the repository root; the other tools share it
```

The private `tools/` workspace member owns dnt and Sampo. It shares the root `deno.lock`, and `mise run check:package`
exercises the resulting tarball in a clean project. The root package manifests describe the published library.

The root `tsconfig.json` supplies TypeScript compiler options. The root `deno.jsonc` is kept in strict JSON syntax
because the Node and Deno release and packaging scripts both read it. Browser tests and benchmarks use
`tests/browser/playwright.config.ts`. The Mise tasks select the suite and preserve separate report directories.

## Tasks

| Task                                       | What it runs                                                                                                 |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `prepare:deps`                             | `deno ci`: the dependency graph exactly as `deno.lock` records it                                            |
| `prepare:fixtures`                         | Downloads the [stored fixtures](fixtures.md) and checks each SHA-256                                         |
| `prepare:browser`                          | The pinned Playwright browsers and their system packages                                                     |
| `check:types`                              | `deno check` on tracked repository TypeScript programs, then `tsc` on the root program and each worker entry |
| `check:format`, `check:lint`, `check:docs` | `deno fmt --check`, `deno lint`, Deno documentation lint for all package entrypoints                         |
| `check:examples`                           | Type-checks the Markdown examples registered in `tools/check/examples.ts`                                    |
| `check:schema`                             | JSON Schemas match their Zod sources (`build:schema` rewrites them)                                          |
| `check:fixtures`                           | No tracked fixture is over 256 KiB, and the fixture manifest is consistent                                   |
| `check:jsr`, `check:package`               | JSR dry run; npm tarball built and tested from a clean consumer                                              |
| `check:exports`                            | Public symbols per subpath match `tests/package/exports.json` (`build:exports` rewrites it)                  |
| `check:versions`                           | `package.json` and `deno.jsonc` carry the same version                                                       |
| `check:actions`                            | Workflows and local actions: jactionlint, zizmor and pinact                                                  |
| `check:shell`, `check:tasks`               | shellcheck on shell scripts; `mise tasks validate`                                                           |
| `check:secrets`                            | Gitleaks scans Git and checks that the native history traversal succeeds                                     |
| `check:security`                           | `deno audit` and osv-scanner, with reviewed, expiring exceptions in `osv-scanner.toml`                       |
| `check:commits`                            | Conventional Commit subjects between `BASE_SHA` and `HEAD_SHA`                                               |
| `test:deno`, `test:node`, `test:bun`       | The discovered tests for that runtime; accepts files, `--family` and `--shard i/n`                           |
| `catalog:coverage`                         | Inspect execution obligations and run scoped format and provider checks.                                     |
| `test:providers`                           | Provider tests against containers started by Testcontainers (Docker required)                                |
| `test:interop`                             | Archive output compared with installed 7-Zip, bsdtar and unzip                                               |
| `test:netlify`                             | The Netlify Blobs client against the frozen SDK closure                                                      |
| `test:browser`                             | Playwright browser tests (Chromium, Firefox, WebKit)                                                         |
| `test:stress`, `test:coverage`             | Shuffled repeats of the portable suite; Deno coverage                                                        |
| `test:ecosystems`                          | unstorage, db0 and RxDB installed fresh at pinned versions                                                   |
| `bench:local`                              | Discovered container-free workloads once, with timing reports; reports in `.tmp/reports/bench/`              |
| `bench:providers`, `bench:browser`         | Provider baselines and browser OPFS benchmarks                                                               |
| `build:wasm`, `check:wasm`, `build:native` | Build or check the Rust kernels. See the [native kernel guide](../native/README.md).                         |
| `check:rust`, `test:rust`, `test:native`   | Run Rust lint, Rust tests, and the native equivalence tests.                                                 |
| `bench:native`                             | Compare TypeScript, Wasm, Node-API, and C ABI hash kernels on Node.js.                                       |
| `release:plan`, `release:version`          | Preview, then write, the next version from Sampo changesets; see [releasing](releasing.md)                   |
| `release:publish`, `release:verify`        | Publish to one registry (`--target npm\|jsr`); install it back in a fresh consumer                           |
| `ci:plan`, `ci:lane`                       | Select the lanes a change needs; run one lane's tasks in order                                               |
| `test:secrets`                             | The pinned Gitleaks scanner against disposable native Git repositories                                       |

Secret scanning preserves Gitleaks' native arguments, including `--log-opts=base..HEAD` and `--staged`, and its standard
output and error streams. A successful scan also requires Git's own successful traversal exit. Missing history objects
fail the check even when Gitleaks returns zero; optional remote-link metadata failures do not invalidate a scan. Git's
temporary Trace2 records are removed when the invocation finishes. Use standalone `--help` or `-h` for scanner help;
every other invocation must produce traversal evidence. `test:secrets` discovers `tools/security/*.integration.ts` and
explicitly supplies the pinned scanner. The portable trace-validation tests remain in the ordinary three-runtime suite.

The type check leaves copied guidance examples and configurations under `.agents/guides/`, `.agents/references/`,
`.agents/skills/` and `.agents/handbook/` to their upstream guidance repository. It still checks local agent programs,
including `.agents/validation/`. Original upstream test snapshots and generated declaration files also remain inert.
Installed-consumer files under `tests/package/consumer/` use the separate package gate. Its actual compiler CLIs check
the packed declarations under portable, Node and Deno ambient environments; the source configuration must not replace
those environments. Host orchestration under `tests/package/` stays in the ordinary source check.

Files that load Bun declarations need a separate compiler group because those declarations change shared browser
globals. Rolldown's Oxc parser identifies their imports, re-exports, import types, literal dynamic imports and leading
triple-slash type references. Quoted examples and ordinary comments do not change a file's group.

The type checker imports the pinned `rolldown/utils` entrypoint directly to avoid Vite's unrelated host probes. When the
discovered test selection includes `tools/check/types.test.ts`, the Deno runner grants `--allow-ffi=node_modules` to
load the installed native parser. Other selections retain their existing permissions; Netlify continues to use its
existing `--allow-all` contract.

## Tests are discovered

A file named `*.test.ts` under `tests/` or `tools/` is a test. `tests/` mirrors `src/`: the test of
`src/archive/zip/aes.ts` is `tests/archive/zip/aes.test.ts`, and shared test code is in `tests/harness/`. A test runs on
Deno, Node.js and Bun unless its name puts it in a family with other needs. The last dotted word before `.test.ts`
selects the family, for example `transfer.provider.test.ts` or `codec.node.test.ts`. The names `provider.test.ts`,
`consumer.test.ts`, `node.test.ts`, `deno.test.ts` and `bun.test.ts` select their family on their own. An operating
system word limits the platforms: `runner.linux.node.test.ts` runs on Node.js on Linux only. `tools/test/discover.ts`
holds these rules, each with its reason. `tests/fixtures/` holds data only, so the walker never enters it.

| Family                | Name                                            | Runs on                             |
| --------------------- | ----------------------------------------------- | ----------------------------------- |
| `provider`            | `provider.test.ts`, `*.provider.test.ts`        | Node.js, with Docker                |
| `interop`             | `consumer.test.ts`, `*.consumer.test.ts`        | Deno, with native archive tools     |
| `netlify`             | `*.netlify.test.ts`                             | Deno, with the acquired SDK closure |
| `process`             | `*.process.test.ts`                             | Deno and Node.js                    |
| `sqlite`              | `*.sqlite.test.ts`                              | Deno and Node.js (`node:sqlite`)    |
| `kv`                  | `*.kv.test.ts`                                  | Deno, with `--unstable-kv`          |
| `deno`, `node`, `bun` | `deno.test.ts`, `*.node.test.ts` and the others | that runtime                        |

A new test needs no other edit: name it for its family. `mise run test:deno -- --list` prints the inventory a run would
use, with each file's family.

An explicitly named family must support the requested runtime. Unknown names, unsupported families and unmatched files
fail before execution, including mixed selections that would otherwise omit one requested family. A fixed CI matrix may
contain an empty shard of a nonempty selection; `--shard i/n` preserves that intentional empty result.

The [installed-package fixtures](package.md) have a separate owner. `check:package` copies real `.test.mjs` files into a
clean npm install, then Node, Deno and Bun discover its `runtime/` tree with their native test commands. TypeScript
discovers `types/portable/**/*.ts` within the same installed consumer. These fixtures must not run through the
repository source aliases or its ordinary portable-suite discovery.

## Find a benchmark

- List runnable local workloads and their runtimes with `node tools/bench/local.ts --list`. Pass a benchmark path to the
  same command without `--list` to run that workload.
- Use `node bench/harness/report.ts` for the curated storage and lifecycle comparison. Run `mise run bench:native` for
  the curated native cohort. The task files declare the included workloads and native prerequisites.
- The embedded Wasm startup probe runs separately as `node bench/native/embedded.ts`. Each cold sample uses a fresh
  process. Its receipt identifies the compressed delivery, Wasm digest and size, runtime, CPU, architecture, and OS.
  Peak RSS is a process measurement.

Run correctness tests and fixture preflight separately from timing. Keep sampled closures limited to the workload and
output consumption. Record the workload file and environment alongside a saved performance claim.

## Choose public imports

Use the subpaths in `deno.jsonc` for consumer examples. The npm tarball uses the same public map. The root
`package.json` also maps checkout imports for Node and Bun, including historical aliases. Underscore-prefixed subpaths
expose low-level implementation contracts used by repository checks and extensions. Consumer guides use the feature
entrypoints, such as `@okikio/opfs/archive/tar/stream` and `@okikio/opfs/archive/zip/write`.

## CI runs the same tasks

`.github/workflows/ci.yml` calls the Quality workflow. Its first job runs `mise run ci:plan`; each selected job then
runs `mise run ci:lane -- <lane>`, which calls the same tasks listed above in order. Every job has a 10-minute limit;
long suites are split into shards.

- **Selection.** `tools/ci/plan.ts` compares the base and head commits. A change limited to Markdown or planning records
  runs only the source checks; any other change runs every lane whose tests exist. In a native pull request stack only
  the top layer runs the full lanes; lower layers run the source checks.
- **Result cache.** A lane records a pass under its exact inputs: the commit's tree, the lane, its shard and the runner
  image release. A later run with the same key skips that lane. The cache never decides what is selected, and a fresh
  dispatch (`fresh: true`) bypasses it.
- **Download caches.** Deno's package downloads, Deno's compiler state and the stored fixtures are cached separately. A
  restored download is still verified: `deno ci` checks the lockfile and fixtures are hashed before use.
- **Playwright.** `prepare:browser` uses the locked Playwright CLI to install browser binaries and their system
  dependencies on the current runner image. The browser test suite installs all three engines, and the browser benchmark
  installs Chromium.
- **Evidence.** A push to `main` selects work changed since the last commit whose CI passed. Release requires a passing
  main-push CI run on the exact commit being published.
