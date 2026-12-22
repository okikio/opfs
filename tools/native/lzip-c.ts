/** Compile and run a C consumer against the locally built Lzip symbols. @module */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const library = resolve(env.OPFS_NATIVE_DIR ?? join(root, ".tmp", "native"));
const scratch = join(root, ".tmp", "lzip-c-host");
const executable = join(scratch, "lzip-c-host");
const fixtures = join(root, "crates", "core", "tests", "fixtures", "lzip");

mkdirSync(scratch, { recursive: true });
spawn(env.CC ?? "cc", [
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-I",
  join(root, "crates", "ffi", "include"),
  join(root, "tools", "native", "lzip-c-host.c"),
  "-L",
  library,
  "-lopfs",
  "-Xlinker",
  "-rpath",
  "-Xlinker",
  library,
  "-o",
  executable,
]);
spawn(executable, [join(fixtures, "concatenated.lz"), join(fixtures, "empty.lz"), join(fixtures, "writer.lz")]);
