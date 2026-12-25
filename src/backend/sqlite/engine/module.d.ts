import type { ExportsType } from "./memory.ts";

/** The SHA-256 digest of the Wasm module that `module.js` was made from. */
export declare const digest: string;

/** Starts one SQLite instance with its own memory. */
export declare function instantiate(): ExportsType;
