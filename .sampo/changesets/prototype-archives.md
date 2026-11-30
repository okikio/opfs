---
npm/@okikio/opfs: patch
---

### OCFL, BagIt and XAR readers keep their methods on a prototype

`openOcfl()`, `openBagit()` and `openXar()` used to return objects whose methods were closures, built again for every
opened value. They now return frozen instances of private classes, with the methods on the prototype and the state in
private fields.

The types, the export paths, the limits, the work counters and the errors do not change. Two uses change:

| Use                                                         | Before      | Now                                                  |
| ----------------------------------------------------------- | ----------- | ---------------------------------------------------- |
| A method taken off a reader, such as `const { read } = bag` | Worked      | Throws a `TypeError`; bind it                        |
| Writing a property on a BagIt bag                           | Was allowed | Throws in strict mode, because the bag is now frozen |

The OCFL and XAR results were already frozen. The `ByteSource` values that `source()` returns are unchanged: their
`read` still works without a receiver.

Bind a method when you need a function value:

```ts
import { openBagit } from "@okikio/opfs/archive/bagit";
import type { BagitInputType } from "@okikio/opfs/archive/bagit";

// Every file and directory of the bag: bagit.txt, the manifests and the payload under data/.
declare const inventory: readonly BagitInputType[];
const bag = await openBagit(inventory);

// Works.
const first = await bag.read("data/report.txt");

// Now throws a TypeError, because `read` has no receiver.
// const { read } = bag;
// await read("data/report.txt");

// Bind it if you need a function value.
const read = bag.read.bind(bag);
```

The affected methods:

| Reader      | Methods                                                         |
| ----------- | --------------------------------------------------------------- |
| OCFL object | `entries`, `source`, `read`, `verifyContent`, `verifyInventory` |
| BagIt bag   | `read`, `source`, `verify`                                      |
| XAR archive | `read`, `source`                                                |
