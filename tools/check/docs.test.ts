import { describe, it } from "node:test";
import { expect } from "@std/expect";
import * as docs from "./docs.ts";

const output = [
  "\u001b[31merror[missing-jsdoc]\u001b[0m: exported symbol is missing JSDoc documentation",
  "  --> /repo/src/a.ts:3:12",
  "",
  "error[private-type-ref]: public type 'ASchema' references private type 'ZodObject'",
  "  --> /repo/src/a.ts:9:14",
  "error[private-type-ref]: public type 'BType' references private type 'InnerType'",
  "  --> /repo/src/b.ts:4:1",
].join("\n");

describe("documentation lint", () => {
  it("reads each finding with its rule and location, without color codes", () => {
    const findings = docs.parse(output);
    expect(findings.map((finding) => `${finding.location} ${finding.rule}`)).toEqual([
      "/repo/src/a.ts:3:12 missing-jsdoc",
      "/repo/src/a.ts:9:14 private-type-ref",
      "/repo/src/b.ts:4:1 private-type-ref",
    ]);
  });
  it("accepts only references to Zod types", () => {
    expect(docs.parse(output).map(docs.accepted)).toEqual([false, true, false]);
  });
});
