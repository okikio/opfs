import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { parse } from "./act.ts";

describe("ci:act arguments", () => {
  it("uses push by default and keeps other arguments in order", () => {
    expect(parse([".github/workflows/ci.yml", "-j", "plan"])).toEqual({
      event: "push",
      workflow: ".github/workflows/ci.yml",
      rest: ["-j", "plan"],
    });
  });

  it("reads --event in both spellings", () => {
    expect(parse(["ci.yml", "--event", "workflow_dispatch"]).event).toBe("workflow_dispatch");
    expect(parse(["ci.yml", "--event=pull_request"]).event).toBe("pull_request");
  });

  it("refuses a missing workflow or event name", () => {
    expect(() => parse([])).toThrow("Name a workflow file");
    expect(() => parse(["--event", "push"])).toThrow("Name a workflow file");
    expect(() => parse(["ci.yml", "--event"])).toThrow("--event needs an event name");
  });
});
