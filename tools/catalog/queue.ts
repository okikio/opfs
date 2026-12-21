/** Inspect the catalog or execute the maintained checks selected by catalog ID and execution lane. @module */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdirSync, mkdtempSync, openSync, statSync, writeFileSync } from "node:fs";
import process, { arch, env, platform, version } from "node:process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { lanes, type LaneType, loadMatrix, type RowType } from "./matrix.ts";
import { proofs, type ProofType } from "./proofs.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const { values } = parseArgs({
  options: {
    id: { type: "string", multiple: true },
    lane: { type: "string", multiple: true },
    run: { type: "boolean" },
    json: { type: "boolean" },
    unmapped: { type: "boolean" },
    check: { type: "boolean" },
    help: { type: "boolean" },
  },
});

if (values.help) {
  console.log("mise run catalog:coverage -- [--id <id>] [--lane <lane>] [--json] [--run | --unmapped]");
  console.log("Repeat --id or --lane to select a batch. Omit --run to inspect without executing.");
  console.log(lanes.join("\n"));
} else {
  main();
}

/** Bind proof definitions to admitted rows and validate literal test inputs. No catalog field is executed. */
function checkProofs(rows: readonly RowType[]): void {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const checks = new Set<string>();
  for (const proof of proofs) {
    assert(!checks.has(proof.id) && /^[a-z0-9-]+$/u.test(proof.id), `Duplicate or invalid proof ID: ${proof.id}`);
    checks.add(proof.id);
    assert(
      proof.records.length && proof.lanes.length && proof.commands.length && proof.scope,
      `Incomplete proof: ${proof.id}`,
    );
    for (const id of proof.records) {
      const row = byId.get(id);
      assert(row && row.route !== "MediaD" && row.route !== "Reference", `Proof owns an invalid record: ${id}`);
    }
    for (const lane of proof.lanes) assert(lanes.includes(lane), `Unknown lane: ${lane}`);
    for (const input of proof.commands.flat().filter((arg) => /^(?:tests|tools|\.\/harness)\//u.test(arg))) {
      assert(statSync(new URL(input, new URL("../../", import.meta.url))).isFile(), `Missing proof input: ${input}`);
    }
  }
}

function wave(value: string): number {
  return /^\d+$/u.test(value) ? Number(value) : 10;
}

/** Make related focused profiles inherit their earliest parent wave, without inheriting the parent's proof. */
function ordered(rows: readonly RowType[]): RowType[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const priorities = new Map<string, number>();
  for (const [order, proof] of proofs.entries()) {
    for (const id of proof.records) if (!priorities.has(id)) priorities.set(id, order);
  }
  const rank = (row: RowType) => priorities.get(row.id) ?? proofs.length;
  const order = (row: RowType) =>
    Math.min(wave(row.sourceWave), ...row.parentIds.map((id) => wave(byId.get(id)!.sourceWave)));
  const external = (row: RowType) => Number(row.route === "MediaD" || row.route === "Reference");
  return [...rows].sort((a, b) =>
    external(a) - external(b) || rank(a) - rank(b) || order(a) - order(b) || (a.id < b.id ? -1 : 1)
  );
}

function git(...args: string[]): string {
  const result = spawnSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd: root, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

/** Keep the actual output and the command per proof. Each batch keeps going after an independent failure. */
function run(proof: ProofType, directory: string) {
  const path = `${directory}/${proof.id}.log`;
  const log = openSync(path, "wx");
  const started = new Date().toISOString();
  const commands: { argv: readonly string[]; exit: number | null; signal: string | null; error?: string }[] = [];
  const execute = (argv: readonly [string, ...string[]]): boolean => {
    const [program, ...args] = argv;
    const childEnv = { ...env, ...proof.env };
    for (const key of Object.keys(childEnv)) if (childEnv[key] === undefined) delete childEnv[key];
    writeFileSync(log, `\n==> ${JSON.stringify(argv)}\n`);
    const result = spawnSync(program, args, { cwd: root, env: childEnv, stdio: ["ignore", log, log] });
    const error = result.error?.message;
    commands.push({ argv, exit: result.status, signal: result.signal, ...(error ? { error } : {}) });
    return result.status === 0;
  };
  let status: "passed" | "blocked" | "failed";
  try {
    status = proof.prerequisite && !execute(proof.prerequisite)
      ? "blocked"
      : proof.commands.every(execute)
      ? "passed"
      : "failed";
  } finally {
    closeSync(log);
  }
  console.error(`${status.padEnd(7)} ${proof.id}  ${path}`);
  return {
    id: proof.id,
    records: proof.records,
    lanes: proof.lanes,
    scope: proof.scope,
    component: proof.component === true,
    commands,
    status,
    started,
    ended: new Date().toISOString(),
    log: path,
  };
}

function main(): void {
  const rows = loadMatrix();
  checkProofs(rows);
  const summary = {
    rows: rows.length,
    parent: rows.filter((row) => row.source === "parent").length,
    focused: rows.filter((row) => row.source === "focused").length,
    mediad: rows.filter((row) => row.route === "MediaD").length,
    references: rows.filter((row) => row.route === "Reference").length,
    laneCount: lanes.length,
    proofCount: proofs.length,
  };
  if (values.check) {
    console.log(JSON.stringify(summary));
    return;
  }

  const ids = new Set(values.id);
  for (const id of ids) assert(rows.some((row) => row.id === id), `Unknown catalog ID: ${id}`);
  const selectedLanes = new Set(values.lane ?? lanes);
  for (const lane of selectedLanes) assert(lanes.includes(lane as LaneType), `Unknown execution lane: ${lane}`);
  const selected = ordered(rows).filter((row) => ids.size === 0 || ids.has(row.id));
  const selectedIds = new Set(selected.map((row) => row.id));
  const applicable = proofs.filter((proof) =>
    proof.records.some((id) => selectedIds.has(id)) && proof.lanes.some((lane) => selectedLanes.has(lane))
  );
  if (values.run) {
    assert(!values.unmapped, "Use --unmapped to inspect gaps, or --run to execute existing commands.");
    assert(applicable.length > 0, "No maintained command matches this selection");
    const timestamp = new Date().toISOString();
    const receipts = `.tmp/reports/catalog/`;
    const commit = git("rev-parse", "HEAD");
    const dirty = git("status", "--porcelain", "--untracked-files=normal") !== "";
    mkdirSync(`${root}${receipts}`, { recursive: true });
    const directory = mkdtempSync(`${root}${receipts}${timestamp.replace(/[:.]/gu, "-")}-`).slice(root.length);
    const results = applicable.map((proof) => run(proof, `${root}${directory}`));
    const receipt = { commit, dirty, timestamp, host: { platform, arch, node: version }, results };
    const receiptPath = `${directory}/receipt.json`;
    writeFileSync(`${root}${receiptPath}`, `${JSON.stringify(receipt, null, 2)}\n`);
    console.error(`Receipt saved to ${receiptPath}`);
    if (values.json) console.log(JSON.stringify(receipt));
    if (results.some((result) => result.status !== "passed")) {
      process.exitCode = 1;
    }
    return;
  }

  const report = selected.map(({ targets, ...row }) => ({
    ...row,
    targets: Object.fromEntries(
      lanes.filter((lane) => selectedLanes.has(lane)).map((lane) => [
        lane,
        {
          ...targets[lane],
          commands: applicable.filter((proof) => proof.records.includes(row.id) && proof.lanes.includes(lane))
            .map((proof) => ({ id: proof.id, scope: proof.scope, component: proof.component === true })),
        },
      ]),
    ),
  }));
  const visible = values.unmapped
    ? report.map((row) => ({
      ...row,
      targets: Object.fromEntries(
        Object.entries(row.targets).filter(([, target]) =>
          ["baseline", "host-required", "optimization"].includes(target.obligation) &&
          !target.commands.some((command) => !command.component)
        ),
      ),
    })).filter((row) => Object.keys(row.targets).length)
    : report;
  if (values.json) {
    console.log(JSON.stringify({ summary, rows: visible }, null, 2));
    return;
  }
  console.log(
    `${summary.rows} catalog records, ${summary.laneCount} execution lanes, ${summary.proofCount} maintained checks\n`,
  );
  for (const row of visible) {
    console.log(`${row.id} · ${row.owner} · ${row.sourceStatus}`);
    console.log(`  ${row.next}`);
    for (const [lane, target] of Object.entries(row.targets)) {
      console.log(
        `  ${lane}: ${target.obligation}${
          target.commands.length ? ` (${target.commands.map(({ id }) => id).join(", ")})` : ""
        }`,
      );
    }
  }
}
