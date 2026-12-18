import { fileURLToPath } from "node:url";
import { defineConfig, devices } from "@playwright/test";
import { env } from "node:process";
import { create } from "./environment.ts";

/** Primary same-origin fixture server. */
const first = "http://127.0.0.1:4173";
/** Secondary origin used only for cross-origin iframe scenarios. */
const second = "http://127.0.0.1:4174";
/** Concrete fixture that returns HTTP 200 when the primary Vite server is ready. */
const firstReady = `${first}/tests/browser/fixtures/index.html`;
/** Concrete fixture that returns HTTP 200 when the secondary Vite server is ready. */
const secondReady = `${second}/tests/browser/fixtures/frame.html`;
/** Whether Playwright should enable CI-only retries and strict focused-test checks. */
const ci = Boolean(env.CI);

/** Benchmarks keep a single origin, one worker and their own report files. */
const benchmark = env.OPFS_BROWSER_MODE === "benchmark";
const report = benchmark ? "browser-bench" : "browser";
const root = fileURLToPath(new URL("../..", import.meta.url));

/** Serve the fixtures from a separate Vite process for each required origin. */
function server(port: number, url: string) {
  const command =
    `deno run --frozen -A npm:vite@^8.3.8 --configLoader native --config tests/browser/vite.config.ts --host 127.0.0.1 --port ${port} --strictPort`;
  return { command: benchmark ? command : `${command} --bypass-lock`, cwd: root, url, reuseExistingServer: false };
}

export default defineConfig({
  globalSetup: fileURLToPath(new URL(benchmark ? "../../bench/browser/input.ts" : "./setup.ts", import.meta.url)),
  // Cleanup and artifact recreation stay inside the writable task-owned namespace.
  outputDir: fileURLToPath(new URL(`../../.tmp/reports/${report}/artifacts`, import.meta.url)),
  testDir: benchmark ? "../../bench/browser" : ".",
  testMatch: "*.spec.ts",
  fullyParallel: !benchmark,
  // Bound browser processes independently from host CPU count and container CPU quotas.
  workers: 1,
  forbidOnly: !benchmark && ci,
  // Retries collect diagnostics; a flaky capability must still fail the gate.
  failOnFlakyTests: true,
  retries: !benchmark && ci ? 2 : 0,
  reporter: benchmark || ci
    ? [[benchmark ? "line" : "github"], ["json", {
      outputFile: fileURLToPath(new URL(`../../.tmp/reports/${report}/results.json`, import.meta.url)),
    }]]
    : "line",
  use: {
    baseURL: first,
    ...(benchmark ? {} : { trace: "retain-on-failure" }),
    launchOptions: { env: create() },
  },
  // Cross-origin test cases also need the iframe server.
  webServer: benchmark ? server(4173, firstReady) : [server(4173, firstReady), server(4174, secondReady)],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
