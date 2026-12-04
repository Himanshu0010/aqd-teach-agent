import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // These run in Node route handlers; load them with Node's require/import instead of bundling.
  // The Flue runtime also uses node:sqlite and boots once per process (see lib/flue.ts).
  serverExternalPackages: ["playwright-core", "steel-sdk", "@flue/runtime"],
};

export default nextConfig;
