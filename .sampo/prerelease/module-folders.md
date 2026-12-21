---
npm/@okikio/opfs: patch
---

Large modules are now folders. Each module keeps its export key, and its main file is `mod.ts` in a folder of the same
name. The types and errors of a module are in `types.ts` and `error.ts` next to it, and the module exports them as
before. Import paths through the package exports do not change.

`@okikio/opfs/kafka` now exports `KafkaResultType`. This is the type of the `receipt` field of `KafkaOutcomeError`. It
had no public name before.
