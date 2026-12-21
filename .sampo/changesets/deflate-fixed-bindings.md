---
npm/@okikio/opfs: patch
---

Use fixed Huffman compression through the Node-API, C ABI, and Wasm backends. Select compressionStrategy fixed for
streaming or call writeFixedDeflate for a buffered result. Existing native stored writes keep their wire format.
