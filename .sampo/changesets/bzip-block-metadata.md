---
npm/@okikio/opfs: patch
---

Native BZip2 block decoders reject invalid Huffman widths, oversubscribed tables and out-of-range selector metadata
before installing a block. The decoder reports malformed metadata before replaying output.
