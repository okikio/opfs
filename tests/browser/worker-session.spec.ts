import { expect } from "@playwright/test";
import { test } from "./profile.ts";

test("two SharedWorker clients share a fixed mount and close independently", async ({ persistent }, info) => {
  info.setTimeout(60_000);
  const page = await persistent.newPage();
  await page.goto("/tests/browser/fixtures/index.html");
  const peer = await persistent.newPage();
  await peer.goto("/tests/browser/fixtures/index.html");
  const mount = `/sessions/${crypto.randomUUID()}`;
  const options = {
    mount,
    replyTimeoutMs: 3500,
    url: `/tests/browser/fixtures/worker-session.ts?mount=${encodeURIComponent(mount)}`,
  };
  for (const tab of [page, peer]) {
    await tab.evaluate(async (options) => {
      const { connectOpfsWorker } = await import("/src/worker.ts" as string) as typeof import("../../src/worker.ts");
      const session = await connectOpfsWorker(options);
      Object.defineProperty(globalThis, "workerSession", { value: session, configurable: true });
    }, options);
  }

  type RealmType = typeof globalThis & { workerSession: import("../../src/worker.ts").OpfsWorkerSessionType };
  await page.evaluate(async () => {
    await (globalThis as RealmType).workerSession.writeFile("/docs/file.txt", "shared", { parents: true });
  });
  expect(
    await peer.evaluate(async () => {
      const session = (globalThis as RealmType).workerSession;
      return [new TextDecoder().decode(await session.readFile("/docs/file.txt")), await session.stat("/docs/file.txt")];
    }),
  ).toEqual(["shared", expect.objectContaining({ kind: "file", size: 6, path: "/docs/file.txt" })]);

  expect(
    await page.evaluate(async (options) => {
      const { connectOpfsWorker } = await import("/src/worker.ts" as string) as typeof import("../../src/worker.ts");
      try {
        await connectOpfsWorker({ ...options, mount: "/other" });
      } catch (error) {
        return (error as { code?: string }).code;
      }
    }, options),
  ).toBe("invalid-operation");
  expect(
    await page.evaluate(async () => {
      const session = (globalThis as RealmType).workerSession;
      try {
        await session.writeFile("/../outside.txt", "outside");
      } catch (error) {
        return (error as { code?: string }).code;
      }
    }),
  ).toBe("invalid-path");

  await page.evaluate(async () => {
    const session = (globalThis as RealmType).workerSession;
    await Promise.all([session.close(), session.close()]);
  });
  expect(
    await page.evaluate(async () => {
      try {
        await (globalThis as RealmType).workerSession.readFile("/docs/file.txt");
      } catch (error) {
        return (error as { code?: string }).code;
      }
    }),
  ).toBe("invalid-operation");
  expect(
    await peer.evaluate(async () => {
      const session = (globalThis as RealmType).workerSession;
      const root = await navigator.storage.getDirectory();
      const parent = await root.getDirectoryHandle("sessions");
      const mount = await parent.getDirectoryHandle(session.mount.split("/").at(-1)!);
      const file = await mount.getFileHandle("large.bin", { create: true });
      const writer = await file.createWritable();
      await writer.truncate(8 * 1024 * 1024 + 1);
      await writer.close();
      try {
        await session.readFile("/large.bin");
      } catch (error) {
        return (error as { code?: string }).code;
      }
    }),
  ).toBe("too-large");
  await test.step("peer can write after the first session closes", async () => {
    expect(
      await peer.evaluate(async () => {
        const session = (globalThis as RealmType).workerSession;
        await session.writeFile("/after.txt", "still open");
        return new TextDecoder().decode(await session.readFile("/after.txt"));
      }),
    ).toBe("still open");
  });
  await page.close();
  await peer.bringToFront();
  await test.step("peer can read the stored data after the first tab closes", async () => {
    expect(
      await peer.evaluate(async (options) => {
        let session = (globalThis as RealmType).workerSession;
        try {
          return new TextDecoder().decode(await session.readFile("/after.txt"));
        } catch (reason) {
          if ((reason as { code?: string }).code !== "unavailable") throw reason;
          // Some hosts retire the worker with its first document. Only a read is retried here.
          const { connectOpfsWorker } = await import(
            "/src/worker.ts" as string
          ) as typeof import("../../src/worker.ts");
          session = await connectOpfsWorker(options);
          Object.defineProperty(globalThis, "workerSession", { value: session, configurable: true });
          return new TextDecoder().decode(await session.readFile("/after.txt"));
        }
      }, options),
    ).toBe("still open");
  });
  await test.step("peer opens the same mount from its own realm", async () => {
    expect(
      await peer.evaluate(async () => {
        const session = (globalThis as RealmType).workerSession;
        const root = await navigator.storage.getDirectory();
        const parent = await root.getDirectoryHandle("sessions");
        const mount = await parent.getDirectoryHandle(session.mount.split("/").at(-1)!);
        const recorded = await (await mount.getFileHandle("after.txt")).getFile();
        return await recorded.text();
      }),
    ).toBe("still open");
    await peer.evaluate(async () => await (globalThis as RealmType).workerSession.close());
  });
});

test("a SharedWorker retires a silent port without relying on a disconnect event", async ({ persistent }) => {
  const page = await persistent.newPage();
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const mount = `/sessions/${crypto.randomUUID()}`;
    const worker = new SharedWorker(`/tests/browser/fixtures/worker-session.ts?mount=${encodeURIComponent(mount)}`, {
      type: "module",
    });
    const port = worker.port;
    try {
      let admitted = false;
      const response = new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("No lease expiry arrived.")), 6000);
        port.onmessage = (message: MessageEvent<{ id: number; ok: boolean }>) => {
          if (message.data.id === 1) {
            admitted = message.data.ok;
            if (admitted) return;
            clearTimeout(timer);
            reject(new Error(`The worker refused the silent-port handshake: ${JSON.stringify(message.data)}`));
            return;
          }
          if (message.data.id !== 0) return;
          clearTimeout(timer);
          resolve({ admitted, reply: message.data });
        };
      });
      port.postMessage({ id: 1, operation: "connect", version: 1, mount });
      return await response;
    } finally {
      port.close();
    }
  });
  expect(result).toMatchObject({ admitted: true, reply: { id: 0, ok: false, error: { code: "unavailable" } } });
});
