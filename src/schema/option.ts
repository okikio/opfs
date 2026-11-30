/**
 * Validate one caller-supplied value with a schema and report a failure as one `TypeError`.
 *
 * Adapters, drivers, integrations and the facade all validate configuration this way, so a mistake reads the same
 * everywhere: `Invalid adapter capabilities.`, with the schema error kept as `cause`.
 *
 * @module
 */

/**
 * Parses `value` with `schema`. Throws `TypeError("Invalid <label>.")` with the schema error as its `cause`.
 *
 * @example
 * ```ts
 * import { z } from "zod";
 * import { parseOption } from "./option.ts";
 *
 * const limit = parseOption(z.number().int().positive(), 4, "filesystem concurrency");
 * ```
 */
export function parseOption<T>(schema: { parse(value: unknown): T }, value: unknown, label: string): T {
  try {
    return schema.parse(value);
  } catch (cause) {
    throw new TypeError(`Invalid ${label}.`, { cause });
  }
}
