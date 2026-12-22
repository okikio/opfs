/** Compile and run the XAR C consumer against the built native library. @module */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { spawn } from "../spawn.ts";

const root = fileURLToPath(new URL("../../", import.meta.url));
const library = resolve(env.OPFS_NATIVE_DIR ?? join(root, ".tmp", "native"));
const scratch = join(root, ".tmp", "xar-c-host");
const fixtures = join(root, "crates", "core", "tests", "fixtures", "xar");
const executable = join(scratch, "xar-c-host");

mkdirSync(scratch, { recursive: true });
spawn(env.CC ?? "cc", [
  "-std=c11",
  "-Wall",
  "-Wextra",
  "-Werror",
  "-I",
  join(root, "crates", "ffi", "include"),
  join(root, "tools", "native", "xar-c-host.c"),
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
  join(fixtures, "apple-gzip-sha256.xar"),
  join(fixtures, "apple-stored-sha1.xar"),
  join(fixtures, "apple-stored-sha512.xar"),
  join(fixtures, "apple-bzip2-sha1.xar"),
  join(fixtures, "libarchive-lzma-sha1.xar"),
  join(fixtures, "libarchive-xz-sha1.xar"),
  join(fixtures, "sparse-prefix.xar"),
  join(fixtures, "apple-zlib-attribute.xar"),
  join(fixtures, "apple-hardlink.xar"),
]);
