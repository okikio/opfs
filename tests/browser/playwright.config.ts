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

export default defineConfig({
  globalSetup: fileURLToPath(new URL("./setup.ts", import.meta.url)),
  // Cleanup and artifact recreation stay inside the writable task-owned namespace.
  outputDir: fileURLToPath(new URL("../../.tmp/reports/browser/artifacts", import.meta.url)),
  testDir: ".",
  testMatch: "*.spec.ts",
  fullyParallel: true,
  // Bound browser processes independently from host CPU count and container CPU quotas.
  workers: 1,
  forbidOnly: ci,
  // Retries collect diagnostics; a flaky capability must still fail the gate.
  failOnFlakyTests: true,
  retries: ci ? 2 : 0,
  reporter: ci
    ? [["github"], ["json", {
      outputFile: fileURLToPath(new URL("../../.tmp/reports/browser/results.json", import.meta.url)),
    }]]
    : "line",
  use: {
    baseURL: first,
    trace: "retain-on-failure",
    launchOptions: { env: create() },
  },
  // Both loopback origins serve this fixture project for the cross-origin tests.
  webServer: [
    {
      command:
        "deno run --frozen -A npm:vite@^8.3.8 --configLoader native --config tests/browser/vite.config.ts --host 127.0.0.1 --port 4173 --strictPort --bypass-lock",
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      url: firstReady,
      reuseExistingServer: false,
    },
    {
      command:
        "deno run --frozen -A npm:vite@^8.3.8 --configLoader native --config tests/browser/vite.config.ts --host 127.0.0.1 --port 4174 --strictPort --bypass-lock",
      cwd: fileURLToPath(new URL("../..", import.meta.url)),
      url: secondReady,
      reuseExistingServer: false,
    },
  ],
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
  ],
});
