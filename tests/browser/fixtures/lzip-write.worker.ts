/// <reference lib="webworker" />

import { serveLzipWriteWorker } from "#src/archive/lzip/mod.ts";
import { type LzipDeliveryType, openLzipNative } from "./lzip.ts";

const options = new URL(globalThis.location.href).searchParams;
const variant = options.get("variant") as LzipDeliveryType["variant"];
const delivery = options.get("delivery") as LzipDeliveryType["delivery"];
serveLzipWriteWorker(
  globalThis,
  variant === "typescript" ? undefined : async () => {
    const backend = await openLzipNative({ variant, delivery });
    if (!backend) throw new TypeError("No Wasm loader for this Lzip fixture.");
    return backend;
  },
);
