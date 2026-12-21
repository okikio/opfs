---
npm/@okikio/opfs: patch
---

Write fixed zlib streams with a preset dictionary. Supply the same original dictionary when decoding. The writer uses
dictionary matches in the first block and charges the dictionary identifier against the output budget.

```ts
import { compressStream, decompressStream } from "@okikio/opfs/codec/native";

const encoder = new TextEncoder();
const dictionary = encoder.encode("dictionary example: record name and value");
const source = new Blob([encoder.encode("record name and value")]).stream();
const packed = compressStream(source, "deflate", { zlibDictionary: dictionary });
const plain = decompressStream(packed, "deflate", { zlibDictionary: dictionary });
console.log(await new Response(plain).text()); // record name and value
```
