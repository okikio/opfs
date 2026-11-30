import { describe, it } from "node:test";
import { expect } from "@std/expect";
import { notes } from "./tag.ts";

describe("release:tag notes", () => {
  const changelog = "# @okikio/opfs\n\n## 0.2.0\n\n### Minor changes\n\n- New thing.\n\n## 0.1.0\n\n- First.\n";

  it("returns the body of the version's section", () => {
    expect(notes(changelog, "0.2.0")).toBe("### Minor changes\n\n- New thing.");
    expect(notes(changelog, "0.1.0")).toBe("- First.");
  });

  it("returns an empty string when the version has no section", () => {
    expect(notes(changelog, "9.9.9")).toBe("");
  });
});
