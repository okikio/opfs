---
npm/@okikio/opfs: patch
---

Compress repeated data on hosts without CompressionStream. The TypeScript DEFLATE writer selects fixed Huffman matches
or stored blocks for gzip, zlib, and raw DEFLATE. ZIP method 8, WARC gzip, and WACZ ZipNum use the same fallback. Set
portableCompression to stored to retain the byte-identical stored profile.
