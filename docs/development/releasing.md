# Publish a tested package release

`@okikio/opfs` is the one package that people install. The same revision goes to three registries: JSR receives the
TypeScript source, and npm and GitHub Packages receive the same ESM tarball, which `tools/npm/pack.ts` builds with dnt.

Parts that cannot be inside that package have the scope `@opfs`. Today these are the native files, because npm chooses
them by platform:

| Package          | npm | GitHub Packages | JSR |
| ---------------- | --- | --------------- | --- |
| `@okikio/opfs`   | yes | yes             | yes |
| `@opfs/native`   | yes | no              | no  |
| `@opfs/native-*` | yes | no              | no  |

GitHub Packages accepts only the scope of the repository's owner, which is `okikio`. JSR has no packages by platform.

Sampo owns release intent, the version and `CHANGELOG.md`. Publication is a separate, manual step that only runs for a
commit whose main-push CI already passed.

```text
changeset in a PR ─► merge to main ─► Release: prepare ─► release/versions PR ─► merge
                                                                                   │
                   verify on registries ◄─ npm + GitHub + JSR ◄ Publish Registries: publish ◄─┘
                                                 (needs passing main CI on this exact commit)
```

## Write release notes that teach

Every consumer-visible change adds a changeset in `.sampo/changesets/` (`node_modules/.bin/sampo add`, or write it by
hand). It tells a consumer what changed, why it matters, and how to use or migrate it. Use a complete example for a
changed API. Explain a failure scenario, resource owner, or compatibility constraint when it affects adoption. Use
diagrams, tables, and before/after output when they make the change clearer. The explanatory quality of esbuild's
changelogs is the standard; a list of commit subjects is insufficient.

```markdown
---
npm/@okikio/opfs: patch
---

Stop pending source reads when shape inspection is cancelled. ...
```

Keep one story per consumer behavior. Breaking changes need explicit migration instructions. Performance claims need the
workload, runtime, input size, units, baseline, variability, and correctness evidence. Do not promise every
specification in a standards family because one profile passed.

For this pre-1.0 package, compatible repairs are patch releases; new capabilities and intentional programming-model
replacements use a minor increment with an explicit migration note. `mise run release:plan` previews the next version
and changelog; pull requests run it too.

## Prepare the version

A push to `main` that adds changesets starts the **Release** workflow's `prepare` job. It runs
`mise run release:version`: Sampo consumes the changesets into `package.json` and `CHANGELOG.md`, and
`tools/release/manifest.ts` copies the version into `deno.jsonc`. The job pushes the result to `release/versions` and
opens a pull request. A pull request opened by the workflow token does not start CI by itself; dispatch **CI** on
`release/versions`, review the changelog, then merge.

## Publish

Dispatch **Publish Registries** on `main` with `operation: publish`. Three conditions gate every registry job:

- **Recorded evidence.** The latest CI run for a push to `main` on this exact commit must have succeeded
  (`tools/ci/evidence.ts release`). An older pass does not count when a newer run on the same commit failed.
- **This run's checks.** The full Quality workflow runs on the same commit; lanes whose exact inputs already passed skip
  their steps through the result cache.
- **No pending changesets.** The version must already be prepared and merged.

Quality builds the npm tarball at the manifest version, tests it in a clean consumer and retains it as
`opfs-npm-candidate`. The npm job downloads those exact bytes and publishes them with provenance. The GitHub Packages
job publishes the same bytes with the token of the workflow. The JSR job publishes the TypeScript source from the same
commit. The npm and JSR jobs authenticate through GitHub OIDC in `publish.yml`.

GitHub makes a new package private. After the first release, open its settings on GitHub and make it public. Readers
need a GitHub token even then, so npm stays the place that the documentation names.

After a partial failure, retry the failed registry on the same commit using `target: npm`, `github` or `jsr`. If npm or
GitHub already has the requested version, its public integrity must match the tested archive. Before tagging the commit
or creating the GitHub release, the workflow installs the exact version from npm, JSR and JSR's npm compatibility
registry in clean consumers and retains their logs.

`operation: validate` runs the evidence and Quality checks without publishing.

When the npm release should include native addons, enable **native_addons** in the same dispatch. Each platform job
installs and loads the exact addon it uploads. The publish job validates that all eight platform manifests and the
loader match the selected version, then publishes the platforms before the loader. The registry's trusted-publisher
entries for those packages use this workflow and the `publish` environment. The npm job can be retried after a partial
addon publication because the task checks the exact registered versions first.

## Claim a new package name

npm accepts a trusted publisher only for a package that exists, and JSR accepts a release only for a package that
exists. [Fledgling](https://github.com/dmno-dev/fledgling) creates the names and lets `publish.yml` release them without
a token. Its settings are in the `fledgling` block of `package.json`. A test fails when that list misses a native
package.

Each command shows a plan. Add `--yes` to apply it.

```sh
npm login                                                  # with 2FA
mise run release:claim -- --target npm                     # every name in package.json
JSR_TOKEN=... mise run release:claim -- --target jsr       # @okikio/opfs
JSR_TOKEN=... mise run release:claim -- --target jsr @opfs/name  # and another name
```

- **Own the npm organization `opfs` first.** Do not merge or publish anything that names `@opfs` before this. Another
  owner of the scope could publish code that `loadNative()` and `loadNodeSqlite()` run.
- **Release within two days.** npm deletes a trusted publisher that has no successful release in that time. Run
  `node_modules/.bin/fledgling sync` to add it again, or after you rename the workflow or its environment.
- **Create a JSR scope by hand** at [jsr.io/new](https://jsr.io/new). Fledgling creates packages, not scopes. The JSR
  token needs full access. It stays on your machine and does not go into CI.
- GitHub Packages needs no claim. The first release creates the package.

## JSR constraints

JSR publishes ESM TypeScript source and generates npm compatibility artifacts. Direct npm packages built here are a
separate distribution path; `@jsr/okikio__...` compatibility names are not the direct npm package names.

Before upload, `deno publish --dry-run` (`mise run check:jsr`) must pass without `--allow-slow-types` or `--no-check`.
Public exports need explicit, portable types. Exclude tests, benchmarks, downloaded suites, reports, caches, temporary
fixtures, and release credentials from the publish set.

[JSR limits](https://jsr.io/docs/quotas-and-limits) require each source file, total uncompressed package, and uploaded
gzip archive to be under 20 MB. [JSR publishing](https://jsr.io/docs/publishing-packages) supports GitHub OIDC for a
package linked to the correct repository. Registry versions are immutable: repair by publishing a new version, never by
overwriting an old one or force-moving a public tag.
