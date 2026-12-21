---
npm/@okikio/opfs: patch
---

Embedded Wasm loaders now use the host Base64 decoder when it is available. This avoids creating an intermediate byte string before checking and compiling the artifact. Existing hosts can still load the same raw and gzip-embedded artifacts through the fallback.
