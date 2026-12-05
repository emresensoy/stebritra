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
  // No `X-Powered-By: Next.js`. Security headers (HSTS, frame-ancestors, nosniff) are set by nginx.
  poweredByHeader: false,
  // Dev request log would print /auth/verify?token=… (production does not log requests).
  logging: { incomingRequests: { ignore: [/\/auth\/verify/] } },
  async rewrites() {
    return isDev ? [{ source: "/api/:path*", destination: `${apiOrigin}/:path*` }] : [];
  },
  // Next answers `/path/` with a 308 to `/path`, and redirect responses never get the `headers()`
  // below. For `/auth/verify/?token=…` that 308 would carry the token without no-store or
  // no-referrer. So the built-in redirect is replaced by the same rule minus `/auth/verify/`,
  // which is served directly (with the headers); the page then drops the token from the URL.
  skipTrailingSlashRedirect: true,
  async redirects() {
    return [{ source: "/:path((?!auth/verify/$).+)/", destination: "/:path", permanent: true }];
  },
  async headers() {
    // The magic-link page URL carries the sign-in token: never leak it via Referer or caches.
    const tokenPageHeaders = [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Cache-Control", value: "no-store" },
    ];
    return ["/auth/verify", "/auth/verify/"].map((source) => ({ source, headers: tokenPageHeaders }));
  },
};

export default nextConfig;
