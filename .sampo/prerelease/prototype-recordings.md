---
npm/@okikio/opfs: patch
---

### MCAP, GeoTIFF, HDF5 and Shapefile readers keep their methods on a prototype

`openMcap()`, `openGeotiff()`, `openHdf5()` and `openShapefile()` used to return objects whose methods were closures,
built again for every opened file. HDF5 also built a second closure object for every `dataset()` call. They now return
frozen instances of private classes, with the methods on the prototype and the state in private fields.

The types, the export paths, the limits, the work counters and the errors do not change. One use changes:

| Use | Before | Now |
| --- | --- | --- |
| A method taken off the reader, such as `const { read } = recording` | Worked | Throws a `TypeError`; bind it |
| A method taken off an HDF5 dataset, such as `const { read } = dataset` | Worked | Throws a `TypeError`; bind it |

The results were already frozen, so property writes still fail as before. The `ByteSource` objects that `source()` and
`attachmentSource()` return are unchanged: their `read` still works without a receiver.

Bind a method when you need a function value:

```ts
import { openHdf5 } from "@okikio/opfs/dataset/hdf5";
import { createBlobSource } from "@okikio/opfs/source";

declare const file: Blob; // A classic HDF5 file, for example from a file input.
const hdf5 = await openHdf5(createBlobSource(file), { profile: "classic-contiguous", allowUnverifiedSource: true });
const dataset = await hdf5.dataset("temperature");

// Works.
const first = await dataset.read({ count: 16 });

// Now throws a TypeError, because `read` has no receiver.
// const { read } = dataset;
// await read();

// Bind it if you need a function value.
const read = dataset.read.bind(dataset);
```

The affected methods:

| Reader | Methods |
| --- | --- |
| MCAP recording | `messages`, `read`, `readAttachment`, `source`, `attachmentSource`, `verify` |
| GeoTIFF raster | `plan`, `read`, `source` |
| HDF5 file | `list`, `dataset` |
| HDF5 dataset | `read`, `source` |
| Shapefile layer | `features`, `read`, `attributes`, `source` |
