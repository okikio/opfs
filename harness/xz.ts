/** Loads the independent XZ corpus for tests and timings. @module */
import { readFile } from "node:fs/promises";

/** Produces one owned buffer from the three-block reference fixture. */
export function xzFixture() {
  return readFile(new URL("../crates/core/tests/fixtures/xz.xz", import.meta.url));
}
