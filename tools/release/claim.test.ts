import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { expect } from "@std/expect";
import { writeWorkspace } from "./claim.ts";

it("gives each JSR name a public package in one workspace", () => {
  const folder = mkdtempSync(join(tmpdir(), "opfs-claim-test-"));
  try {
    writeWorkspace(folder, ["@okikio/opfs", "@opfs/example"]);
    const read = (path: string) => JSON.parse(readFileSync(join(folder, path, "package.json"), "utf8"));
    expect(read(".")).toEqual({ private: true, workspaces: ["*"] });
    expect([read("0"), read("1")]).toEqual([{ name: "@okikio/opfs" }, { name: "@opfs/example" }]);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
