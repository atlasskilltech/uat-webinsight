import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Competitor Intelligence was removed; send old bookmarks to the dashboard.
  async redirects() {
    return [{ source: "/competitors/:path*", destination: "/", permanent: false }];
  },
};

export default nextConfig;
