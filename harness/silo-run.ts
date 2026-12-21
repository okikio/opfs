/** Run the Rust and JavaScript conformance consumers against one disposable Silo container. @module */
import { siloBytes } from "#harness/silo.ts";
import { createS3Client } from "#src/backend/s3/client.ts";
import { openSilo } from "#tests/backend/s3/silo.ts";
import { spawn } from "../tools/spawn.ts";

await using silo = await openSilo();
const client = createS3Client(silo);
await client.put("payload", siloBytes(), { signal: AbortSignal.timeout(30_000) });

// The container owns the bucket. Only its child test processes receive the fixture credentials.
const env = {
  OPFS_SILO_ENDPOINT: silo.endpoint,
  OPFS_SILO_BUCKET: silo.bucket,
  OPFS_SILO_BUCKET_URL: `${silo.endpoint}/${silo.bucket}`,
  OPFS_SILO_CREDENTIALS: `${silo.credentials.accessKeyId}:${silo.credentials.secretAccessKey}`,
  OPFS_SILO_C_HOST: undefined,
};
spawn("cargo", ["run", "--locked", "-p", "opfs-s3", "--example", "silo"], { env });
spawn("node", ["--test", "tests/native/s3-live.ts"], { env });
