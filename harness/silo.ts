/** A session owns one temporary object on a disposable Silo endpoint. @module */
import { env } from "node:process";
import { close } from "#src/close.ts";
import { createS3Client, type S3ClientOptionsType } from "#src/backend/s3/client.ts";

/** Both consumers use this offset and these sample sizes. */
export const siloAt = 255;
export const siloSizes = [4096, 262144];

/** Ranged workload bytes. The caller decides how to use the uploaded fixture. */
export const siloBytes = () => Uint8Array.from({ length: 1024 * 1024 }, (_, index) => index % 251);

/** Give both baseline and Rust reads the same deadline. */
export const siloDeadline = () => AbortSignal.timeout(15_000);

/** Opens a private object, with teardown after the consumer settles. */
export async function openSiloObject(options: Pick<S3ClientOptionsType, "partSize" | "multipart" | "fetch"> = {}) {
  const { OPFS_SILO_ENDPOINT, OPFS_SILO_BUCKET, OPFS_SILO_CREDENTIALS } = env;
  if (!OPFS_SILO_ENDPOINT || !OPFS_SILO_BUCKET || !OPFS_SILO_CREDENTIALS?.includes(":")) {
    throw new Error("Set OPFS_SILO_ENDPOINT, OPFS_SILO_BUCKET and OPFS_SILO_CREDENTIALS for a disposable bucket.");
  }
  const [accessKeyId, secretAccessKey] = OPFS_SILO_CREDENTIALS.split(":", 2) as [string, string];
  const client = createS3Client({
    ...options,
    endpoint: OPFS_SILO_ENDPOINT,
    bucket: OPFS_SILO_BUCKET,
    region: "us-east-1",
    credentials: { accessKeyId, secretAccessKey },
  });
  const key = `ranges/雪 Ⅲ-${crypto.randomUUID()}.bin`;
  const fixture = siloBytes();
  const restore = () => client.put(key, fixture, { signal: siloDeadline() });
  const retire = () => client.delete(key, { signal: siloDeadline() });
  try {
    await restore();
  } catch (reason) {
    await close([retire], [reason]);
    throw reason;
  }
  return {
    client,
    key,
    fixture,
    restore,
    [Symbol.asyncDispose]: retire,
  };
}
