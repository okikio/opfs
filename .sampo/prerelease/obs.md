---
npm/@okikio/opfs: minor
---

Read selected byte ranges from a native Huawei Cloud OBS object through `@okikio/opfs/obs`.

Supply the bucket object URL, a header signer, and a Fetch transport. The source checks the strong ETag and exact range,
and verifies the version response when a version ID is requested. Symbolic links are refused.
