import type { Adapter } from "../../adapter/definition.ts";
import { createRecordAdapter } from "../../adapter/record.ts";
import {
  createDb0Driver,
  type Db0Database,
  type Db0DriverOptionsType,
  type Db0PrimitiveType,
  type Db0Statement,
} from "./driver.ts";

/**
 * Options for the db0 adapter. They are the db0 driver's options: see {@link Db0DriverOptionsType}.
 */
export type Db0AdapterOptionsType = Db0DriverOptionsType;

/** db0 database, parameter, and statement contracts consumed by the driver. */
export type { Db0Database, Db0PrimitiveType, Db0Statement };

/**
 * Creates the OPFS primitive translation over a db0 database driver.
 *
 * The adapter owns the configured driver wrapper. The injected db0 Database is
 * closed only when `disposeDatabase` is enabled on the driver options.
 */
export async function createDb0Adapter(
  database: Db0Database,
  options: Db0AdapterOptionsType = {},
): Promise<Adapter> {
  return createRecordAdapter(await createDb0Driver(database, options), {
    name: "db0",
    disposeDriver: true,
  });
}
