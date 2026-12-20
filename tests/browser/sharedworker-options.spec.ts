import { expect } from "@playwright/test";
import { test } from "./profile.ts";

for (const type of ["classic", "module"] as const) {
  test(`opens a native ${type} SharedWorker`, async ({ persistent }) => {
    const page = await persistent.newPage();
    await page.goto("/tests/browser/fixtures/index.html");
    const value = await page.evaluate(async (type) => {
      const { connectOpfsWorker } = await import("/src/worker.ts" as string) as typeof import("../../src/worker.ts");
      const mount = `/native/${crypto.randomUUID()}`;
      const script = type === "classic" ? "classic-session.js" : "worker-session.ts";
      await using session = await connectOpfsWorker({
        mount,
        url: `./${script}?mount=${encodeURIComponent(mount)}`,
        workerOptions: { type, credentials: "same-origin" },
        replyTimeoutMs: 8000,
      });
      await session.writeFile("/proof.txt", type);
      return new TextDecoder().decode(await session.readFile("/proof.txt"));
    }, type);
    expect(value).toBe(type);
  });
}

test("opens an OPFS session through the published ponyfill without native SharedWorker", async ({ persistent }) => {
  const page = await persistent.newPage();
  await page.addInitScript(() => Reflect.deleteProperty(globalThis, "SharedWorker"));
  await page.goto("/tests/browser/fixtures/index.html");
  const output = await page.evaluate(async () => {
    const { open } = await import(
      "/tests/browser/fixtures/ponyfill-session.ts" as string
    ) as typeof import("./fixtures/ponyfill-session.ts");
    return await open();
  });
  expect(output).toBe("ponyfill");
});

test("cleans up after port startup and heartbeat failures", async ({ persistent }) => {
  const page = await persistent.newPage();
  await page.goto("/tests/browser/fixtures/index.html");
  const result = await page.evaluate(async () => {
    const { connectOpfsPort, connectOpfsWorker } = await import(
      "/src/worker.ts" as string
    ) as typeof import("../../src/worker.ts");
    const deadline = { mount: "/cleanup", replyTimeoutMs: 3000 };
    let created = false;
    const invalidOptions = await connectOpfsWorker({
      ...deadline,
      url: "./unused.ts",
      replyTimeoutMs: 0,
      createWorker() {
        created = true;
        throw new Error("created with invalid settings");
      },
    }).then(() => false, (error: unknown) => error instanceof RangeError);
    const startup = new MessageChannel();
    let startupClosed = 0;
    const closeStartup = startup.port1.close.bind(startup.port1);
    startup.port1.start = () => {
      throw new Error("startup");
    };
    startup.port1.close = () => {
      startupClosed++;
      closeStartup();
    };
    const startupError = await connectOpfsPort(startup.port1, deadline).then(
      () => "opened",
      (error: Error) => error.message,
    );
    startup.port2.close();

    const heartbeat = new MessageChannel();
    let heartbeatClosed = 0;
    const closeHeartbeat = heartbeat.port1.close.bind(heartbeat.port1);
    const post = heartbeat.port1.postMessage.bind(heartbeat.port1);
    heartbeat.port1.close = () => {
      heartbeatClosed++;
      closeHeartbeat();
    };
    heartbeat.port1.postMessage = (message: { operation: string }) => {
      if (message.operation === "ping") throw new Error("heartbeat");
      post(message);
    };
    heartbeat.port2.onmessage = ({ data }) => {
      if (data.operation === "connect") heartbeat.port2.postMessage({ id: data.id, ok: true, value: 300 });
    };
    try {
      await using session = await connectOpfsPort(heartbeat.port1, deadline);
      const readError = await session.readFile("/pending.txt").then(
        () => "read",
        (error: { code: string }) => error.code,
      );
      return { created, invalidOptions, startupError, startupClosed, readError, heartbeatClosed };
    } finally {
      heartbeat.port2.close();
    }
  });
  expect(result).toEqual({
    created: false,
    invalidOptions: true,
    startupError: expect.stringContaining("startup"),
    startupClosed: 1,
    readError: "unavailable",
    heartbeatClosed: 1,
  });
});
