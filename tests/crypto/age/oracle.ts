/** Typed test-only injection of the shared Deno native cipher transport. */
import { env } from "node:process";
import { fileURLToPath } from "node:url";
import { createDenoAgeOracle as createOracle } from "../../fixtures/age/provider.ts";
import { AgeError } from "../../../src/crypto/age/mod.ts";
import type { AgeAead } from "../../../src/crypto/age/mod.ts";

export interface AgeTestCipherType extends AgeAead {
  encrypt(
    key: Uint8Array<ArrayBuffer>,
    nonce: Uint8Array<ArrayBuffer>,
    plain: Uint8Array<ArrayBuffer>,
  ): Promise<Uint8Array>;
}
/** The caller selects the binary; construction never starts a child. */
export function createDenoAgeOracle(executable: string): AgeTestCipherType {
  return createOracle(executable, fileURLToPath(new URL("../../fixtures/age/oracle.ts", import.meta.url)), AgeError, {
    PATH: env.PATH ?? "",
    ...(env.SystemRoot ? { SystemRoot: env.SystemRoot } : {}),
  });
}
