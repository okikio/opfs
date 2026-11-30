import type { Adapter } from "../../adapter/definition.ts";
import { createObjectAdapter, type ObjectAdapterOptionsType } from "../../adapter/object/mod.ts";
import type { AzureClient } from "./client.ts";
import { createAzureDriver } from "./driver.ts";

/**
 * Options for the Azure Blob adapter. They are the object adapter's options: see {@link ObjectAdapterOptionsType}.
 */
export type AzureAdapterOptionsType = ObjectAdapterOptionsType;

/** Creates the OPFS translation over an injected Azure Blob protocol client. */
export function createAzureAdapter(
  client: AzureClient,
  options: AzureAdapterOptionsType = {},
): Adapter<AzureClient> {
  return createObjectAdapter(createAzureDriver(client), options);
}
