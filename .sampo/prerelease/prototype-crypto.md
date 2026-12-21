---
npm/@okikio/opfs: patch
---

### QCOW2 and Cryptomator readers keep their methods on a prototype

`openQcow2()` and `openCryptomator()` used to return objects whose methods were closures, built again for every opened
value. Cryptomator also built a new closure object for every file that `vault.open()` returned. They now return frozen
instances of private classes, with the methods on the prototype and the state in private fields.

The types, the export paths, the limits, the work counters and the errors do not change. One use changes: a method taken
off the object, such as `const { read } = image`, now throws a `TypeError`. Bind it when you need a function value.

A Cryptomator plaintext file is also a `ByteSource`, so its `read` still works without a receiver. Only its
`readVerified`, `verify` and `[Symbol.asyncDispose]` moved to the prototype. The `ByteSource` that `image.source()`
returns is unchanged too.

```ts
import { openQcow2 } from "@okikio/opfs/image/qcow2";
import { createBlobSource } from "@okikio/opfs/source";

declare const file: Blob; // A QCOW2 image, for example from a file input.
const image = await openQcow2(createBlobSource(file), { allowUnverifiedSource: true });

// Works.
const first = await image.read({ offset: 0, length: 512 });

// Now throws a TypeError, because `read` has no receiver.
// const { read } = image;
// await read({ offset: 0, length: 512 });

// Bind it if you need a function value.
const read = image.read.bind(image);
```

The affected methods:

| Reader                     | Methods                                                                 |
| -------------------------- | ----------------------------------------------------------------------- |
| QCOW2 image                | `map`, `read`, `source`                                                 |
| Cryptomator vault          | `decryptName`, `open`, `[Symbol.asyncDispose]`                          |
| Cryptomator plaintext file | `readVerified`, `verify`, `[Symbol.asyncDispose]` (`read` is unchanged) |
