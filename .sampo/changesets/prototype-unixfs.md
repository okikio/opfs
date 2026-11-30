---
npm/@okikio/opfs: patch
---

### UnixFS and ArFS readers keep their methods on a prototype

`openUnixfs()` and `openArfs()` used to return objects whose methods were closures, built again for every opened value.
UnixFS also built a new closure object for every `open()` call, and ArFS for every file entity. They now return frozen
instances of private classes, with the methods on the prototype and the state in private fields.

The types, the export paths, the limits, the work counters and the errors do not change. One use changes: a method taken
off a node, view or file, such as `const { read } = file`, now throws a `TypeError`. Bind it when you need a function
value. UnixFS symlinks have no methods and stay plain frozen objects. The `ByteSource` values that `source()` returns
are unchanged: their `read` still works without a receiver.

```ts
import { openUnixfs } from "@okikio/opfs/content/unixfs";
import type { UnixfsBlockReaderType } from "@okikio/opfs/content/unixfs";

declare const rootCid: string; // The CID of a UnixFS file.
declare const readBlock: UnixfsBlockReaderType; // Returns one block by CID, for example from an indexed CAR.
const node = await openUnixfs(rootCid, readBlock, { subtle: crypto.subtle });
if (node.kind === "file") {
  // Works.
  const first = await node.read({ length: 64 });

  // Now throws a TypeError, because `read` has no receiver.
  // const { read } = node;
  // await read();

  // Bind it if you need a function value.
  const read = node.read.bind(node);
}
```

The affected methods:

| Reader                | Methods                    |
| --------------------- | -------------------------- |
| UnixFS file           | `read`, `verify`, `source` |
| UnixFS directory      | `open`                     |
| UnixFS HAMT directory | `open`, `list`             |
| ArFS view             | `file`, `list`             |
| ArFS file             | `read`, `source`           |
