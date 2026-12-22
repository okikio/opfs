/** Compile and run a C consumer against the locally built LZO1X symbols. @module */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const library = resolve(env.OPFS_NATIVE_DIR ?? join(root, ".tmp", "native"));
const scratch = join(root, ".tmp", "lzo-c-host");
const executable = join(scratch, "lzo-c-host");
const fixtures = join(root, "crates", "core", "tests", "fixtures", "lzo");

mkdirSync(scratch, { recursive: true });
spawn(env.CC ?? "cc", [
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-I",
  join(root, "crates", "ffi", "include"),
  join(root, "tools", "native", "lzo-c-host.c"),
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
spawn(executable, [
  join(fixtures, "repeated-liblzo2.lzo"),
  join(fixtures, "repeated-portable.lzo"),
  join(scratch, "repeated-native.lzo"),
]);
