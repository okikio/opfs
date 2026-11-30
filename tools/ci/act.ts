/**
 * Run one GitHub Actions workflow locally with act: `mise run ci:act <workflow> [--event <name>] [act arguments]`.
 *
 * The first argument is the workflow file. `--event <name>` (or `--event=<name>`) selects the event; act's default is
 * `push`. Every other argument goes to act unchanged, in order.
 *
 * @module
 */
import process from "node:process";
import { spawn } from "../spawn.ts";

/** The act invocation for one workflow: the event, then `--workflows <file>`, then the other arguments. */
export interface ActType {
  readonly event: string;
  readonly workflow: string;
  readonly rest: readonly string[];
}

/** Reads the task arguments. Throws when the workflow or an `--event` value is missing. */
export function parse(args: readonly string[]): ActType {
  const [workflow, ...others] = args;
  if (!workflow || workflow.startsWith("-")) {
    throw new Error("Name a workflow file, for example .github/workflows/ci.yml");
  }
  let event = "push";
  const rest: string[] = [];
  for (let at = 0; at < others.length; at++) {
    const value = others[at]!;
    if (value === "--event") {
      const next = others[++at];
      if (!next) throw new Error("--event needs an event name");
      event = next;
    } else if (value.startsWith("--event=")) event = value.slice("--event=".length);
    else rest.push(value);
  }
  return { event, workflow, rest };
}

if (import.meta.main) {
  const act = parse(process.argv.slice(2));
  spawn("act", [act.event, "--workflows", act.workflow, ...act.rest]);
}
