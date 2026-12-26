import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";

const root = fileURLToPath(new URL("../..", import.meta.url));

export default {
  output: "standalone",
  outputFileTracingRoot: root,
  turbopack: { root },
  poweredByHeader: false,
  // `pnpm typecheck` runs tsc itself; Next's own check does not know TypeScript 7.
  typescript: { ignoreBuildErrors: true },
} satisfies NextConfig;
