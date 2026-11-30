/**
 * Checksum and digest kernels in the `@okikio/opfs-native` Node-API addon, for Node.js, Bun and Deno.
 *
 * This module never imports the addon. The caller installs `@okikio/opfs-native`, imports it, and passes it in, the
 * same way `createNodeAgeAead()` takes `node:crypto`:
 *
 * ```ts ignore
 * import addon from "@okikio/opfs-native";
 * import { createNodeNative } from "@okikio/opfs/native/node";
 *
 * const native = createNodeNative(addon);
 * ```
 *
 * The addon borrows each input for the call and returns new buffers. Deno loads Node-API addons only from a
 * `node_modules` folder, and the addon has the access of the process that loads it.
 *
 * @module
 */
import { toHex } from "./mod.ts";
import type { Checksum, Crc64Check, Native, Sha256Digest } from "./types.ts";

/** The protocol version of `crates/node` that this adapter speaks. */
export const NODE_ABI_VERSION = 1;

/** The exports of the `@okikio/opfs-native` addon, protocol version 1. */
export interface NodeAddon {
  /** The protocol version of the addon. */
  readonly ABI_VERSION: number;
  /** Advances a CRC-32 register over `bytes`. */
  crc32(bytes: Uint8Array, state: number): number;
  /** A CRC-64/XZ check class. */
  readonly Crc64: new () => Crc64Check;
  /** A SHA-256 digest class. */
  readonly Sha256: new () => Checksum & { digest(): Uint8Array };
}

/** Kernels in a loaded Node-API addon. */
export interface NodeNative extends Native {
  /** Where the kernels run. */
  readonly backend: "node";
  /** Advances a CRC-32 register over `bytes`, as `crc32` in `src/hash.ts` does. */
  readonly crc32: (bytes: Uint8Array, state?: number) => number;
  /** Opens a CRC-64/XZ check. */
  readonly createCrc64: () => Crc64Check;
  /** Opens a SHA-256 digest. */
  readonly createSha256: () => Sha256Digest;
}

/** Wraps a loaded `@okikio/opfs-native` addon. Throws when its protocol version differs. */
export function createNodeNative(addon: NodeAddon): NodeNative {
  if (addon.ABI_VERSION !== NODE_ABI_VERSION) {
    throw new TypeError(`The addon speaks protocol ${addon.ABI_VERSION}; this adapter needs ${NODE_ABI_VERSION}.`);
  }
  return {
    backend: "node",
    crc32: (bytes, state = 0xffffffff) => addon.crc32(bytes, state >>> 0) >>> 0,
    createCrc64: () => new addon.Crc64(),
    createSha256: () => {
      const state = new addon.Sha256();
      return {
        reset: () => state.reset(),
        update: (bytes) => state.update(bytes),
        digest: () => state.digest(),
        hex: () => toHex(state.digest()),
      };
    },
  };
}
