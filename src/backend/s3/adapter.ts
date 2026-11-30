import type { Adapter } from "../../adapter/definition.ts";
import { createObjectAdapter, type ObjectAdapterOptionsType } from "../../adapter/object/mod.ts";
import type { S3Client } from "./client.ts";
import { createS3Driver } from "./driver.ts";

/**
 * Options for the S3 adapter. They are the object adapter's options: see {@link ObjectAdapterOptionsType}.
 */
export type S3AdapterOptionsType = ObjectAdapterOptionsType;

/**
 * Creates the OPFS translation over a preconfigured S3 protocol client.
 *
 * The client remains independently useful. A configured S3 driver is inserted
 * between the protocol client and filesystem adapter so limits, requirements,
 * and provider optimization policy remain separately inspectable.
 */
export function createS3Adapter(client: S3Client, options: S3AdapterOptionsType = {}): Adapter<S3Client> {
  return createObjectAdapter(createS3Driver(client), options);
}
