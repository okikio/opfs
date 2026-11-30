import { createD1Driver } from "./driver.ts";
import type { D1Binding, D1DriverOptionsType } from "./driver.ts";
import { createRecordAdapter } from "../../adapter/record.ts";
import type { Adapter } from "../../adapter/definition.ts";

/** Open the canonical record projection while retaining application ownership of the injected D1 binding. */
export async function createD1Adapter(
  database: D1Binding,
  options: D1DriverOptionsType = {},
): Promise<Adapter> {
  return createRecordAdapter(await createD1Driver(database, options), { name: "d1", disposeDriver: true });
}
