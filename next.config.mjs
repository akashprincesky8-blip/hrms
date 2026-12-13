/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // Lets a second production build (e.g. for Lighthouse) live beside a running dev server.
  ...(process.env.NEXT_DIST_DIR ? { distDir: process.env.NEXT_DIST_DIR } : {}),
  reactStrictMode: true,
  // Keep runtime-resolving packages outside the bundler: the AI SDK reads its
  // config file at runtime; pdfkit/fontkit load AFM font metrics from disk.
  serverExternalPackages: ["z-ai-web-dev-sdk", "pdfkit", "fontkit", "linebreak", "png-js"],
  async headers() {
    const isDev = process.env.NODE_ENV !== "production";
    // Pragmatic CSP: Next.js needs inline scripts and inline styles; strict
    // per-request nonces would break the PWA registration and dev tooling.
    const csp = [
      "default-src 'self'",
      `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
    ].join("; ");
    return [
      {
        // Apply the security headers to every route (pages + APIs).
        source: "/:path*",
        headers: [
          { key: "Content-Security-Policy", value: csp },
          // HSTS only in production (HTTPS deployments); sending it over
          // plain-HTTP localhost dev would pin browsers to https there.
          ...(isDev ? [] : [{ key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains; preload" }]),
          { key: "X-Frame-Options", value: "DENY" },
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
          // Camera stays same-origin: face enrolment and the kiosk need it.
          { key: "Permissions-Policy", value: "camera=(self), microphone=(), payment=(), geolocation=(self)" },
        ],
      },
      {
        source: "/vendor/face-api.esm.js",
        headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
      },
      {
        source: "/face-models/:file*",
        headers: [
          { key: "Cache-Control", value: "public, max-age=31536000, immutable" },
          { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
        ],
      },
      {
        source: "/clock/sw.js",
        headers: [{key:"Service-Worker-Allowed",value:"/clock"},{key:"Cache-Control",value:"no-store"}],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Cache-Control", value: "no-store, no-cache, must-revalidate" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        source: "/clock/manifest.webmanifest",
        headers: [{ key: "Content-Type", value: "application/manifest+json" },{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
      {
        source: "/manifest.json",
        headers: [{ key: "Cache-Control", value: "public, max-age=3600" }],
      },
    ];
  },
};

export default nextConfig;
