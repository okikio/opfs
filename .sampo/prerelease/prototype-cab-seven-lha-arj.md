---
npm/@okikio/opfs: patch
---

### CAB, 7z, LHA and ARJ readers keep their methods on a prototype

`openCab()`, `openSeven()`, `openLha()` and `openArj()` used to return objects whose methods were closures, built again
for every opened archive. They now return frozen instances of private classes, with the methods on the prototype and
the state in private fields.

The types and the `@okikio/opfs/archive/*` export paths do not change. One use changes: a method that you take off the
archive loses its receiver and throws a `TypeError`. Call it on the archive, or bind it:

```ts
import { openLha } from "@okikio/opfs/archive/lha";
import { createBlobSource } from "@okikio/opfs/source";

declare const file: Blob; // An LHA archive, for example from a file input.
const archive = await openLha(createBlobSource(file), { allowUnverifiedSource: true });

// Works.
const bytes = (await archive.read(0)).bytes;

// Now throws a TypeError, because `read` has no receiver.
// const { read } = archive;
// await read(0);

// Bind it if you need a function value.
const read = archive.read.bind(archive);
```

The affected methods are `read` on all four archives and `member` on LHA and ARJ. A `ByteSource` from `member()` keeps
working when its `read` is detached, as before.
