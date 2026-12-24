/**
 * The origin users reach the app on, for absolute redirects.
 *
 * Behind a reverse proxy, the Next.js standalone server builds `request.url`
 * from its own listen address (e.g. `https://localhost:3030`), so a redirect
 * built from it sends the browser to localhost. Production therefore uses
 * the configured public origin: WEBAUTHN_ORIGIN, or `https://<WEBAUTHN_RP_ID>`
 * (the same values passkeys use). Client headers such as X-Forwarded-Host are
 * never trusted for this, so a forged header cannot redirect elsewhere.
 * Without configuration (development, tests) the request URL's origin is kept.
 *
 * Edge-safe: no Node imports (used by middleware).
 */
type OriginEnv = { WEBAUTHN_ORIGIN?: string; WEBAUTHN_RP_ID?: string; [name: string]: string | undefined };

export function publicOrigin(env: OriginEnv, requestUrl: string): string {
  const configured = env.WEBAUTHN_ORIGIN?.trim() || (env.WEBAUTHN_RP_ID?.trim() ? `https://${env.WEBAUTHN_RP_ID.trim()}` : "");
  if (configured) {
    try {
      const url = new URL(configured);
      if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
    } catch {
      // Fall through to the request origin; webauthn.ts reports bad values.
    }
  }
  return new URL(requestUrl).origin;
}

/** An absolute URL for `path` on the public origin. */
export function publicUrl(path: string, requestUrl: string, env: OriginEnv = process.env): URL {
  return new URL(path, publicOrigin(env, requestUrl));
}
