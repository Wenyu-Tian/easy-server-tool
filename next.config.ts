import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["ssh2", "ws", "archiver", "better-sqlite3"],
  devIndicators: false,
};

export default nextConfig;
