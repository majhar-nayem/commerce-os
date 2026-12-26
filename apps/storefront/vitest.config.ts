import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/**/*.test.{ts,tsx}"] },
  // The guard against importing server code into the browser means nothing under a test runner.
  resolve: { alias: { "server-only": fileURLToPath(new URL("test/nothing.ts", import.meta.url)), "@": fileURLToPath(new URL("src", import.meta.url)) } },
});
