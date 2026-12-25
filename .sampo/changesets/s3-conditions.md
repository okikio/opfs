---
npm/@okikio/opfs: minor
---

### Refuse an S3 write condition that the service ignores

Some S3-compatible services accept `If-Match` and `If-None-Match` and ignore them. A client with
`conditionalWrite: false` still sent these headers, so a write that had to fail could replace another writer's object
and report success. The client now refuses `ifMatch`, `ifNoneMatch` and `revision` before the first request.

You can also ask a service which conditions it enforces:

```ts
import { createS3Client } from "@okikio/opfs/s3";
import { probeConditionalWrites } from "@okikio/opfs/s3/probe";

const probe = await probeConditionalWrites(createS3Client(options), { prefix: "tmp/" });
const client = createS3Client({ ...options, conditionalWrite: probe.create && probe.replace });
```

**Migration:** a client with `conditionalWrite: false` that passes a condition now gets a `TypeError`. Remove the
condition where one program writes. Where several programs write, use a service that enforces conditions, or a new key
for each version. `FileSystem.copyFile()` without `exclusive` works as before.
