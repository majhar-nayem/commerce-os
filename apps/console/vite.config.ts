import react from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

const EDGE = { target: "http://localhost:3000", headers: { origin: "http://localhost:3000" } };

export default defineConfig({
  plugins: [react()],
  build: { target: "es2023", sourcemap: false, assetsInlineLimit: 0 },
  // `pnpm exec vite` serves the source; the API and sign-in stay with the edge.
  // The edge takes writes from its own origin only, so they are sent on as if from there.
  server: { port: 5173, proxy: { "/api": EDGE, "/auth": EDGE } },
  test: { environment: "jsdom", include: ["test/**/*.test.{ts,tsx}"] },
});
