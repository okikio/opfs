---
npm/@okikio/opfs: patch
---

### Parquet, ORC, netCDF, FITS and Zarr readers keep their methods on a prototype

`openParquet()`, `openOrc()`, `openNetcdf()`, `openFits()` and `openZarr()` used to return objects whose methods were
closures, built again for every opened file. They now return frozen instances of private classes, with the methods on
the prototype and the state in private fields.

The types and the export paths do not change. Two uses change:

| Use | Before | Now |
| --- | --- | --- |
| A method taken off the dataset, such as `const { read } = dataset` | Worked | Throws a `TypeError`; bind it |
| Writing a property on a netCDF, FITS or Zarr result | Was allowed | Throws in strict mode, because the result is frozen |

Parquet and ORC results were already frozen. Bind a method when you need a function value:

```ts
import { openParquet } from "@okikio/opfs/dataset/parquet";
import { createBlobSource } from "@okikio/opfs/source";

declare const file: Blob; // A Parquet file, for example from a file input.
const dataset = await openParquet(createBlobSource(file), { allowUnverifiedSource: true });

// Works.
const first = await dataset.read(0);

// Now throws a TypeError, because `read` has no receiver.
// const { read } = dataset;
// await read(0);

// Bind it if you need a function value.
const read = dataset.read.bind(dataset);
```

The affected methods are `read` on all five readers and `verify` on FITS. Parquet and ORC now share one class that binds
and deduplicates the caller ledgers; the ledger charges do not change.
