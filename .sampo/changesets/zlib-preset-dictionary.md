---
npm/@okikio/opfs: patch
---

Read RFC 1950 zlib streams that use a preset dictionary. Pass the original dictionary as zlibDictionary when you open
the stream. OPFS checks the identifier before exposing decoded bytes and keeps at most 32 KiB of dictionary history.

```ts
import { decompressStream } from "@okikio/opfs/codec/native";

const dictionary = new TextEncoder().encode("OPFS preset dictionary: example value ");
const packed = Uint8Array.of(120, 249, 12, 27, 13, 229, 195, 195, 3, 0, 146, 229, 10, 115);
const stream = decompressStream(new Blob([packed]).stream(), "deflate", { zlibDictionary: dictionary });
console.log(await new Response(stream).text()); // example value example value
```
