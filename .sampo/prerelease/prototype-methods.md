---
npm/@okikio/opfs: patch
---

### The B2 client and the MIME archive keep their methods on a prototype

`createB2Client()` and `openMime()` used to return an object whose methods were closures, built again for every client
and every opened message. They now return an instance of a private class. The methods are on the prototype, so two
clients share one copy of each method, and the state is in private fields. This follows the design of the other provider
clients, such as `createGcsClient()` and `createAzureClient()`.

The types do not change: `createB2Client()` still returns `B2Client` and `openMime()` still returns a frozen
`MimeArchive`. One use changes. A method that you take off the object loses its receiver, so call methods on the object:

```ts
import { openMime } from "@okikio/opfs/archive/mime";
import { createBlobSource } from "@okikio/opfs/source";

const message = "Content-Type: text/plain\r\n\r\nhello";
const source = createBlobSource(new Blob([message]));

const archive = await openMime(source, { allowUnverifiedSource: true });
// Works: the method is called on the archive.
const first = await archive.read(0);

// Before this release this also worked. Now `read` has no receiver and throws a TypeError.
// const { read } = archive;
// await read(0);

// If you need a function value, bind it.
const read = archive.read.bind(archive);
```

The B2 client calls the borrowed `fetch` without a receiver, as before, so a browser's `fetch` does not throw "Illegal
invocation".
