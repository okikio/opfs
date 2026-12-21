/** Map immutable catalog identities to the execution targets maintained in the delivery matrix. @module */
import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const storage = new URL("planning/storage/", root);
const read = (path: string) => readFileSync(new URL(path, storage), "utf8");

const hostLanes = [
  "ts_direct",
  "ts_transfer_workers",
  "ts_sab_workers",
  "cargo_scalar",
  "native_simd",
  "native_threads",
  "native_simd_threads",
  "c_abi",
  "napi_rs",
  "wasi_host",
] as const;

const flags = [
  "simd0_workers0_threads0",
  "simd0_workers0_threads1",
  "simd0_workers1_threads0",
  "simd0_workers1_threads1",
  "simd1_workers0_threads0",
  "simd1_workers0_threads1",
  "simd1_workers1_threads0",
  "simd1_workers1_threads1",
] as const;

type Lane = typeof hostLanes[number] | `wasm_${"raw" | "inline" | "gzip"}_${typeof flags[number]}`;
const wasm = <const Delivery extends "raw" | "inline" | "gzip">(delivery: Delivery) =>
  flags.map((flag) => `wasm_${delivery}_${flag}` as const);

/** Raw, inline and gzip artifacts each own all SIMD, Worker and shared-memory combinations. */
export const lanes: readonly Lane[] = [...hostLanes, ...wasm("raw"), ...wasm("inline"), ...wasm("gzip")];
export type LaneType = Lane;

/** The snapshot tracks an intended obligation, not a successful execution. */
export const obligations = {
  B: "baseline",
  H: "host-required",
  O: "optimization",
  N: "inapplicable",
  A: "requires-worker",
  R: "reference",
  D: "mediad",
} as const;

type ObligationCode = keyof typeof obligations;
type TargetType = { obligation: typeof obligations[ObligationCode]; hint?: "S" | "K" | "M" };

export interface RowType {
  readonly source: "parent" | "focused";
  readonly id: string;
  readonly name: string;
  readonly parentIds: readonly string[];
  readonly scope: string;
  readonly route: string;
  readonly owner: string;
  readonly constraint: string;
  readonly sourceStatus: string;
  readonly entrypoint: string;
  readonly implementation: string;
  readonly operation: string;
  readonly kernel: string;
  readonly next: string;
  readonly reference: string;
  readonly documentedOperation: string;
  readonly sourceWave: string;
  readonly candidates: {
    readonly evidence: string;
    readonly rust: string;
    readonly typescript: string;
    readonly boundary: string;
  };
  readonly targets: Readonly<Record<LaneType, TargetType>>;
}

const fields = [
  "source",
  "id",
  "name",
  "catalog_group",
  "parent_ids",
  "scope",
  "route",
  "proposed_owner",
  "record_constraint",
  "current_status",
  "current_export",
  "current_source",
  "current_operation",
  "native_kernel_scope",
  "first_delivery_and_proof",
  "source_reference",
  "documented_operation",
  "parent_wave",
  "candidate_evidence",
  "candidate_rust",
  "candidate_typescript",
  "candidate_boundary",
  ...lanes,
] as const;

function target(value: string, row: string, lane: LaneType): TargetType {
  const match = /^(?:([SKM])>)?([BHONARD])$/u.exec(value);
  assert(match, `Invalid obligation for ${row} / ${lane}: ${value}`);
  const hint = match[1] as TargetType["hint"];
  const obligation = obligations[match[2] as ObligationCode];
  return hint === undefined ? { obligation } : { obligation, hint };
}

/** Validate both source catalogs, retained parent links, and every source and lane reference. */
export function loadMatrix(): RowType[] {
  const parents = JSON.parse(read("research/catalog.json")).entries as { id: string }[];
  const focused = JSON.parse(read("research/formats.json")).entries as { id: string }[];
  const crosswalk = JSON.parse(read("research/crosswalk.json")).links as { focused_id: string; parent_ids: string[] }[];
  const exports = JSON.parse(readFileSync(new URL("deno.jsonc", root), "utf8")).exports as Record<string, string>;
  const known = new Map([
    ...parents.map(({ id }) => [id, "parent"] as const),
    ...focused.map(({ id }) => [id, "focused"] as const),
  ]);
  assert.equal(known.size, parents.length + focused.length, "Catalog IDs must be distinct");

  const links = new Map(crosswalk.map(({ focused_id, parent_ids }) => [focused_id, parent_ids]));
  const [header, ...lines] = read("delivery/targets.tsv").trimEnd().split(/\r?\n/u);
  assert.deepEqual(header?.split("\t"), fields, "The delivery matrix column contract changed");
  const rows: RowType[] = [];
  for (const line of lines) {
    const values = line.split("\t");
    assert.equal(values.length, fields.length, `Unexpected field count: ${values[1]}`);
    const get = (field: typeof fields[number]) => values[fields.indexOf(field)]!;
    const id = get("id");
    const source = known.get(id);
    assert(source && source === get("source"), `Unknown, duplicated or misrouted catalog ID: ${id}`);
    known.delete(id);
    const parentIds = get("parent_ids").split("; ").filter(Boolean);
    assert.deepEqual(parentIds, links.get(id) ?? [], `Catalog links differ: ${id}`);
    const entrypoint = get("current_export");
    const implementation = get("current_source");
    if (entrypoint || implementation) {
      assert.equal(exports[entrypoint], `./${implementation}`, `Export and source differ: ${id}`);
      assert(statSync(new URL(implementation, root)).isFile(), `Missing source for ${id}: ${implementation}`);
    }
    const targets = Object.fromEntries(lanes.map((lane) => {
      const result = target(get(lane), id, lane);
      if (lane.endsWith("workers0_threads1")) {
        assert(
          ["requires-worker", "inapplicable", "reference", "mediad"].includes(result.obligation),
          `Threaded Wasm requires an agent: ${id}`,
        );
      }
      return [lane, result] as const;
    })) as Record<LaneType, TargetType>;
    const route = get("route");
    if (route === "MediaD" || route === "Reference") {
      const obligation = route === "MediaD" ? "mediad" : "reference";
      assert(
        Object.values(targets).every((lane) => lane.obligation === obligation),
        `Ownership differs across lanes: ${id}`,
      );
    }
    rows.push({
      source,
      id,
      name: get("name"),
      parentIds,
      scope: get("scope"),
      route,
      owner: get("proposed_owner"),
      constraint: get("record_constraint"),
      sourceStatus: get("current_status"),
      entrypoint,
      implementation,
      operation: get("current_operation"),
      kernel: get("native_kernel_scope"),
      next: get("first_delivery_and_proof"),
      reference: get("source_reference"),
      documentedOperation: get("documented_operation"),
      sourceWave: get("parent_wave"),
      candidates: {
        evidence: get("candidate_evidence"),
        rust: get("candidate_rust"),
        typescript: get("candidate_typescript"),
        boundary: get("candidate_boundary"),
      },
      targets,
    });
  }
  assert.equal(known.size, 0, `Missing catalog IDs: ${[...known.keys()].join(", ")}`);
  return rows;
}
