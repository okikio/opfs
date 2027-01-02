---
npm/@okikio/opfs: minor
---

Mount and conditionally replace a selected file inside nested S3 objects using 7z COPY, gzip, and resolved Cryptomator
content. Preserve inline archive metadata and require reopening after a stale or unconfirmed publication.

```ts
import { openS3Nested } from "@okikio/opfs/s3/nested";
import type { S3Client } from "@okikio/opfs/s3";

export async function replace(client: S3Client, text: string) {
  await using files = await openS3Nested(client, "backup.7z", [
    { format: "7z", member: "notes.gz" },
    { format: "gzip" },
  ]);
  await files.writeFile("/file", text);
}
```

Each edited 7z parent uses independent streams and inline metadata. Untouched COPY and supported LZMA streams keep their
original packed bytes. Replacement members use COPY. The mount borrows the client and, for a Cryptomator content layer,
the open vault. Concurrent writers publish only when their snapshot ETag still matches.
