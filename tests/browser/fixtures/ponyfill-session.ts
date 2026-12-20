import { SharedWorkerPonyfill } from "@okikio/sharedworker/ponyfill";
import { connectOpfsWorker } from "../../../src/worker.ts";

export async function open(): Promise<string> {
  if (typeof SharedWorker !== "undefined") throw new Error("Native SharedWorker must be absent in this test.");
  const mount = `/ponyfill/${crypto.randomUUID()}`;
  const worker = new Worker(`./port-session.ts?mount=${encodeURIComponent(mount)}`, { type: "module" });
  const ponyfill = new SharedWorkerPonyfill(worker);
  try {
    await using session = await connectOpfsWorker({
      url: "./port-session.ts",
      mount,
      createWorker() {
        const { port1, port2 } = new MessageChannel();
        ponyfill.postMessage("opfs-session", [port2]);
        return { port: port1, errors: ponyfill };
      },
    });
    await session.writeFile("/proof.txt", "ponyfill");
    return new TextDecoder().decode(await session.readFile("/proof.txt"));
  } finally {
    ponyfill.terminate();
  }
}
