import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  async rewrites() {
    return [
      { source: "/events", destination: "/api/replay/events" },
      { source: "/events.jsonl", destination: "/api/replay/events" },
      { source: "/articles.json", destination: "/api/replay/articles" },
    ];
  },
};

export default nextConfig;