---
npm/@okikio/opfs: patch
---

Write raw DEFLATE, zlib, and gzip streams, including gzip TAR, on hosts without a matching CompressionStream codec. The
TypeScript fallback writes stored blocks. Leave room in maxOutputBytes for block and framing overhead.
