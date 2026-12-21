/** Node test preload for portable code in a host without native acceleration. @module */
import { permission } from "node:process";

for (const capability of ["addon", "ffi", "worker", "child", "net"]) {
  if (!permission || permission.has(capability)) {
    throw new Error(`The restricted test host must deny ${capability}. Start Node with --permission.`);
  }
}
for (
  const name of ["WebAssembly", "SharedArrayBuffer", "Worker", "Atomics", "DecompressionStream", "CompressionStream"]
) {
  Object.defineProperty(globalThis, name, { value: undefined, writable: false, configurable: false });
}
