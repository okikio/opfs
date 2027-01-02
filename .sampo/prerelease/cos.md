---
npm/@okikio/opfs: minor
---

Read selected byte ranges from a native Tencent Cloud COS object through `@okikio/opfs/cos`.

Supply the virtual-hosted object URL, a Fetch transport, and a signer. The signer receives the final range and
`If-Match` headers. Include `versionId` in the URL to require that version in both the metadata and range responses.
