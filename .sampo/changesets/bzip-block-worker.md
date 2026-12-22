---
npm/@okikio/opfs: minor
---

BZip2 streams can run inverse BWT and CRC verification in a dedicated Worker using transferred or ordinary shared
buffers. Pass a fresh Worker factory as `verificationWorker` and initialize the endpoint with `serveBzipBlockWorker`.
Framing, budgets, and output stay with the stream.
