/** Thin WebDAV filesystem translation; client and driver own protocol and publication limits. @module */
import type { WebdavClient } from "./client.ts";
import { createWebdavDriver } from "./driver.ts";
import type { WebdavProjectionOptionsType } from "./driver.ts";
import { createFileAdapter } from "../../adapter/file.ts";
import type { Adapter } from "../../adapter/definition.ts";

/** Materialization ceiling is explicit; the client and credentials remain borrowed. */
export interface WebdavAdapterOptionsType extends WebdavProjectionOptionsType {
  /** Name of the adapter, for inspection. */
  readonly name?: string;
}

/** Rejects append/update and streamed writes before I/O through driver hard admission. */
export function createWebdavAdapter(client: WebdavClient, options: WebdavAdapterOptionsType = {}): Adapter {
  return createFileAdapter(createWebdavDriver(client, options), options);
}
