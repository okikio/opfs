import { createCloudflareKvDriver } from "./driver.ts";
import type { CloudflareKvBinding, CloudflareKvOptionsType } from "./driver.ts";
import { createObjectAdapter } from "../../adapter/object/mod.ts";
import type { ObjectAdapterOptionsType } from "../../adapter/object/mod.ts";
import type { Adapter } from "../../adapter/definition.ts";

/** Eventual object-name projection. The reserved driver prefix and optional virtual prefix remain separate. */
export function createCloudflareKvAdapter(
  binding: CloudflareKvBinding,
  options: CloudflareKvOptionsType,
  projection: ObjectAdapterOptionsType = {},
): Adapter {
  return createObjectAdapter(createCloudflareKvDriver(binding, options), projection);
}
