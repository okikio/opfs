---
npm/@okikio/opfs: minor
---

Expose the read-only archive adapter at @okikio/opfs/adapter/archive, keep the existing view alias, and document the
Worker and native contracts used by public entrypoints.

Use the
[S3-to-7z filesystem example](https://github.com/okikio/opfs/blob/main/docs/archive/seven.md#read-an-s3-archive-as-a-filesystem)
to connect a revision-bound object source to the adapter. Each open filesystem owns its adapter. The archive reader
borrows the source and remains responsible for member verification.
