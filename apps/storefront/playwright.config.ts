import { defineConfig } from "@playwright/test";

// Against the running stack: deploy/compose/up.sh first. The tests buy things, so they need its data fresh.
export default defineConfig({
  testDir: "e2e",
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  forbidOnly: process.env.CI !== undefined,
  reporter: process.env.CI === undefined ? "list" : "github",
  use: {
    baseURL: process.env.STOREFRONT_URL ?? "http://localhost:3001",
    trace: "retain-on-failure",
    ...(process.env.CHROMIUM_PATH === undefined ? {} : { launchOptions: { executablePath: process.env.CHROMIUM_PATH } }),
  },
});
