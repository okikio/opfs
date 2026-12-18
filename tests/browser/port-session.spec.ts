import { expect } from "@playwright/test";
import { test } from "./profile.ts";

for (const transport of ["dedicated worker", "service worker", "iframe"] as const) {
  test(`shares a fixed mount over a port hosted by ${transport}`, async ({ persistent }) => {
    const page = await persistent.newPage();
    await page.goto("/tests/browser/fixtures/index.html");
    const mount = `/ports/${crypto.randomUUID()}`;
    const query = `?mount=${encodeURIComponent(mount)}`;
    if (transport === "iframe") {
      await page.evaluate((query) => {
        const iframe = document.createElement("iframe");
        iframe.src = `./port-session.html${query}`;
        document.body.append(iframe);
      }, query);
      await expect(page.frameLocator("iframe").locator("html")).toHaveAttribute("data-ready", "true");
    }
    const receipt = await page.evaluate(async ({ mount, query, transport }) => {
      const { connectOpfsPort } = await import("/src/worker.ts" as string) as typeof import("../../src/worker.ts");
      let worker: Worker | undefined;
      let registration: ServiceWorkerRegistration | undefined;
      const origin = location.origin;
      try {
        let send: (port: MessagePort) => void;
        if (transport === "iframe") {
          const frame = document.querySelector("iframe")?.contentWindow;
          if (!frame) throw new Error("Missing test frame.");
          send = (port) => frame.postMessage("opfs-session", origin, [port]);
        } else if (transport === "service worker") {
          registration = await navigator.serviceWorker.register(`./port-session.ts${query}`, { type: "module" });
          const active = (await navigator.serviceWorker.ready).active;
          if (!active) throw new Error("Missing active service worker.");
          send = (port) => active.postMessage("opfs-session", [port]);
        } else {
          const dedicated = worker = new Worker(`./port-session.ts${query}`, { type: "module" });
          send = (port) => dedicated.postMessage("opfs-session", [port]);
        }

        const connect = (requested = mount) => {
          const { port1, port2 } = new MessageChannel();
          send(port2);
          return connectOpfsPort(port1, { mount: requested, replyTimeoutMs: 5000 });
        };
        const mismatch = await connect("/elsewhere").then(
          async (session) => {
            await session.close();
            return "accepted";
          },
          (error: { code?: string }) => error.code,
        );
        await using first = await connect();
        await using second = await connect();
        await first.writeFile("/shared.txt", "one fixed mount");
        await first.close();
        const shared = new TextDecoder().decode(await second.readFile("/shared.txt"));
        await second.writeFile("/live.txt", "peer remains live");
        const peer = await second.stat("/live.txt");
        return { mismatch, shared, peerSize: peer.kind === "file" ? peer.size : null };
      } finally {
        worker?.terminate();
        await registration?.unregister();
      }
    }, { mount, query, transport });
    expect(receipt).toEqual({ mismatch: "invalid-operation", shared: "one fixed mount", peerSize: 17 });
  });
}
