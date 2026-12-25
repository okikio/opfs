/**
 * Ask an S3-compatible service whether it enforces write conditions.
 *
 * Amazon S3 rejects a write when `If-Match` or `If-None-Match` does not hold. Some compatible services ignore these
 * headers and answer with success, so a lost update looks like a normal write. No header or version number tells the
 * difference. Only a write that must fail does.
 *
 * ```ts ignore
 * import { createS3Client } from "@okikio/opfs/s3";
 * import { probeConditionalWrites } from "@okikio/opfs/s3/probe";
 *
 * const probe = await probeConditionalWrites(createS3Client(options), { prefix: "tmp/" });
 * const client = createS3Client({ ...options, conditionalWrite: probe.create && probe.replace });
 * ```
 *
 * Run it once for a service and keep the answer. It writes and deletes one small object, so it needs those rights.
 *
 * @module
 */
import type { S3Client } from "./client.ts";
import { S3CommitError, S3Error } from "./error.ts";
import { close } from "../../close.ts";

/** Which write conditions the service enforces. */
export interface ConditionalWritesType {
  /** `If-None-Match: *` refuses to replace an object that exists. */
  readonly create: boolean;
  /** `If-Match` refuses to replace an object that changed. */
  readonly replace: boolean;
}

/** Settings for {@link probeConditionalWrites}. */
export interface ConditionalWritesProbeOptionsType {
  /** The start of the temporary object's key. A random name follows it. Defaults to no prefix. */
  readonly prefix?: string;
  /** Stops the probe. The temporary object is still deleted. */
  readonly signal?: AbortSignal;
}

/** An ETag that no object has. */
const unknown = '"00000000000000000000000000000000"';

/** Sends a write that must fail. Only the answer 412 shows that the service checked the condition. */
async function isEnforced(write: Promise<unknown>): Promise<boolean> {
  try {
    await write;
    return false;
  } catch (error) {
    // The client cannot know what a 5xx answer did to a write, so it wraps that error.
    const answer = error instanceof S3CommitError ? error.cause : error;
    if (answer instanceof S3Error && answer.status === 412) return true;
    // The service knows the header and does not support it. A client that sends it could never write.
    if (answer instanceof S3Error && answer.status === 501) return false;
    throw error;
  }
}

/**
 * Writes one temporary object, tries to replace it with two conditions that do not hold, and deletes it.
 *
 * The client must have `conditionalWrite: true`, which is the default. Otherwise it refuses the conditions itself. Any
 * other failure, such as a missing right, is thrown: it says nothing about conditions.
 *
 * It tests single writes. A service can treat the end of a multipart upload or a copy in another way.
 */
export async function probeConditionalWrites(
  client: S3Client,
  options: ConditionalWritesProbeOptionsType = {},
): Promise<ConditionalWritesType> {
  const key = `${options.prefix ?? ""}opfs-probe-${crypto.randomUUID()}`;
  const signal = options.signal === undefined ? {} : { signal: options.signal };
  const body = (value: number) => Uint8Array.of(value);
  let primary: readonly unknown[] = [];
  try {
    await client.put(key, body(0), signal);
    return {
      create: await isEnforced(client.put(key, body(1), { ifNoneMatch: "*", ...signal })),
      replace: await isEnforced(client.put(key, body(2), { ifMatch: unknown, ...signal })),
    };
  } catch (error) {
    primary = [error];
    throw error;
  } finally {
    await close([() => client.delete(key)], primary);
  }
}
