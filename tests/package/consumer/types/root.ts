/** Compile the installed portable root with actual Deno, independently of repository aliases. */
import { createFileSystem, type FileSystem } from "@okikio/opfs";
import { createMemoryAdapter } from "@okikio/opfs/adapter/memory";
const fileSystem: FileSystem = createFileSystem(createMemoryAdapter());
await fileSystem.writeFile("/types.txt", "ok", { parents: true });
