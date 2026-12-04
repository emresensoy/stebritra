import type { NextConfig } from "next";

const isDev = process.env.NODE_ENV === "development";

// Production: nginx sends /api/* to the Nest API with the prefix stripped. In dev this rewrite does
// the same, so the browser always calls the API same-origin at /api/... (session cookie, no CORS).
const apiOrigin = (process.env.API_ORIGIN ?? "http://127.0.0.1:3111").replace(/\/+$/, "");

const nextConfig: NextConfig = {
  cacheComponents: true,
  partialPrefetching: true,
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  // Dev request log would print /auth/verify?token=… (production does not log requests).
  logging: { incomingRequests: { ignore: [/^\/auth\/verify/] } },
  async rewrites() {
    return isDev ? [{ source: "/api/:path*", destination: `${apiOrigin}/:path*` }] : [];
  },
  async headers() {
    // The magic-link page URL carries the sign-in token: never leak it via Referer or caches.
    return [
      {
        source: "/auth/verify",
        headers: [
          { key: "Referrer-Policy", value: "no-referrer" },
          { key: "Cache-Control", value: "no-store" },
        ],
      },
    ];
  },
};

export default nextConfig;
