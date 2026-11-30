---
npm/@okikio/opfs: patch
---

### WIM and UDF readers keep their methods on a prototype

`openWim()`, the image view from `wim.image()`, and `openUdf()` used to return objects whose methods were closures,
built again for every opened file. They now return frozen instances of private classes. The methods are on the
prototype, so all opened archives share one copy of each method, and the state is in private fields. This is the same
design as `openMime()` and `createB2Client()` in the previous release.

The types do not change. One use changes: a method that you take off the object loses its receiver and throws a
`TypeError`. Call methods on the object, or bind them:

```ts
import { openUdf } from "@okikio/opfs/archive/udf";
import { createBlobSource } from "@okikio/opfs/source";

declare const file: Blob; // A UDF image, for example from a file input.
const archive = await openUdf(createBlobSource(file), { allowUnverifiedSource: true });

// Works: the method is called on the archive.
const first = await archive.read(0);

// Before this release this also worked. Now `read` has no receiver and throws a TypeError.
// const { read } = archive;
// await read(0);

// If you need a function value, bind it.
const read = archive.read.bind(archive);
```

The same applies to `read`, `source` and `image` on a WIM archive, `read` and `source` on a WIM image view, and `read`
and `member` on a UDF archive.

Memory: one opened WIM archive with one image view now holds about 6.8 KB of heap instead of 7.8 KB (Deno 2.9, the
XPRESS test image, 2,000 open archives kept alive). Open, index and read time did not change beyond run-to-run noise.
