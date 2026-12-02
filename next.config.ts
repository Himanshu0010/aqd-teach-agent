import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Playwright and the Steel SDK run in Node route handlers; load them with Node's require.
  serverExternalPackages: ["playwright-core", "steel-sdk"],
};

export default nextConfig;
