/**
 * Lint the documentation of every public entry point.
 *
 * `node tools/check/docs.ts`
 *
 * Each subpath in `deno.json` `exports` is a page on JSR. This check runs `deno doc --lint` over all of the entry files
 * at once, so a symbol that only one subpath exports is checked too:
 *
 * ```text
 *   deno.json exports ─► deno doc --lint <every entry file> ─► findings ─► fail unless the list is empty
 * ```
 *
 * One kind of finding is accepted. Zod schemas have types such as `ZodObject<…, $strict>`, and `z.infer` gives
 * `output<…>`. These names belong to Zod, not to this package, so a public schema cannot avoid them. A
 * `private-type-ref` finding whose private name is a Zod type is not a failure. A private name that this package
 * declares is a failure: export the type, with TSDoc, from the entry point that uses it.
 *
 * @module
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));

/** Type names that Zod declares. A public schema refers to them, and this package cannot export them. */
const zod = /^(?:Zod[A-Z]\w*|\$\w+|output|input|core)$/u;

/** One finding of `deno doc --lint`: its rule, its message and the location line under it. */
export interface FindingType {
  readonly rule: string;
  readonly message: string;
  readonly location: string;
}

/** Split the text output of `deno doc --lint` into findings. */
export function parse(output: string): FindingType[] {
  // deno colors its output when it thinks it writes to a terminal; remove the escape codes first.
  // deno-lint-ignore no-control-regex -- ANSI color codes start with the ESC control character.
  const lines = output.replace(/\u001b\[[0-9;]*m/gu, "").split("\n");
  const findings: FindingType[] = [];
  for (let index = 0; index < lines.length; index++) {
    const head = /^error\[([\w-]+)\]: (.*)$/u.exec(lines[index]!);
    if (!head) continue;
    const location = /-->\s+(\S+)/u.exec(lines[index + 1] ?? "")?.[1] ?? "";
    findings.push({ rule: head[1]!, message: head[2]!, location });
  }
  return findings;
}

/** True when the finding is a reference to a Zod type, which a public schema cannot avoid. */
export function accepted(finding: FindingType): boolean {
  if (finding.rule !== "private-type-ref") return false;
  const name = /references private type '([^']+)'/u.exec(finding.message)?.[1];
  return name !== undefined && zod.test(name);
}

if (import.meta.main) {
  const map = (JSON.parse(readFileSync(`${root}deno.json`, "utf8")) as { exports: Record<string, string> }).exports;
  // A file export, such as the Wasm module, has no TSDoc to lint; its exports are recorded by `check:exports`.
  const files = [...new Set(Object.values(map))].filter((file) => file.endsWith(".ts")).sort();
  const result = spawnSync("deno", ["doc", "--lint", ...files], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const findings = parse(`${result.stdout}\n${result.stderr}`);
  const failures = findings.filter((finding) => !accepted(finding));
  for (const finding of failures) console.error(`${finding.location} ${finding.rule}: ${finding.message}`);
  console.log(
    `${files.length} entry files, ${
      findings.length - failures.length
    } accepted Zod references, ${failures.length} failures`,
  );
  // deno exits non-zero when it reports any finding, so the exit code alone cannot tell accepted findings apart.
  if (failures.length > 0 || (result.status !== 0 && findings.length === 0)) process.exit(1);
}
