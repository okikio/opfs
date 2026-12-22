/** Compile and run the Snappy C consumer against the locally built native library. @module */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const library = resolve(env.OPFS_NATIVE_DIR ?? join(root, ".tmp", "native"));
const scratch = join(root, ".tmp", "snappy-c-host");
const executable = join(scratch, "snappy-c-host");

mkdirSync(scratch, { recursive: true });
spawn(env.CC ?? "cc", [
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-I",
  join(root, "crates", "ffi", "include"),
  join(root, "tools", "native", "snappy-c-host.c"),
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
spawn(executable, [join(root, "crates", "core", "tests", "fixtures", "snappy", "libsnappy.sz")]);
