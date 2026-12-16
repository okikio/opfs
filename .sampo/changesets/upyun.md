---
npm/@okikio/opfs: minor
---

Read UPYUN file or folder metadata and stream a complete file through `@okikio/opfs/upyun`.

```ts
import { openUpyunFile } from "@okikio/opfs/upyun";
import type { UpyunOptionsType } from "@okikio/opfs/upyun";

export async function download(url: string, options: UpyunOptionsType, destination: WritableStream<Uint8Array>) {
  const file = openUpyunFile(url, options);
  await (await file.download()).pipeTo(destination);
}
```

The application supplies the signer and Fetch transport. HEAD describes the path at the time of the request. A later
download opens the current file, so the metadata and download can observe different revisions.
