/**
 * Tally XML/HTTP client with SSRF guards.
 *
 * Posting to a user-supplied endpoint is a classic SSRF hole, so this module
 * only talks to RFC1918 / unique-local targets: the endpoint must use
 * http(s), must not carry credentials, its port must match the configured
 * Tally port (default 9000), hostnames must resolve exclusively to private
 * addresses, and the socket is pinned to the first validated address so DNS
 * cannot be rebound between validation and connection. Link-local addresses
 * (169.254.0.0/16, fe80::/10 — where cloud metadata services live) are never
 * allowed. Loopback (127.0.0.0/8, ::1, localhost) is allowed only when the
 * configuration says so (see `loopbackAllowed`). Redirects are never followed
 * (node:http does not follow them and a 3xx is not a success) and environment
 * proxies are not used; the response size is capped. Network failures surface
 * as one generic message so the endpoint cannot be used to probe the LAN.
 */

import net from "node:net";
import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { ApiError } from "./errors";
import { logError } from "./logger";
import { tallyReplyHasErrors } from "./tally-xml";

export const DEFAULT_TALLY_ENDPOINT = "http://localhost:9000";
export const MAX_TALLY_XML_BYTES = 5 * 1024 * 1024;
export const MAX_TALLY_RESPONSE_BYTES = 256 * 1024;
export const TALLY_UNREACHABLE = "Could not reach the Tally server. Check that Tally is running with its XML server enabled and that the endpoint in Settings is right";

function stripIpBrackets(hostname: string): string {
  return String(hostname || "").replace(/^\[|\]$/g, "");
}

/** Loopback + RFC1918 + RFC4193 unique-local only; link-local (cloud metadata) is excluded. */
export function isPrivateLanAddress(address: string): boolean {
  const value = stripIpBrackets(address).toLowerCase();
  const family = net.isIP(value);
  if (family === 4) {
    const parts = value.split(".").map(Number);
    if (parts[0] === 127 || parts[0] === 10) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    return parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31;
  }
  if (family === 6) {
    if (value === "::1") return true;
    if (value === "fd00:ec2::254") return false; // AWS IMDS IPv6
    return value.startsWith("fc") || value.startsWith("fd");
  }
  return false;
}

/** 127.0.0.0/8, ::1 and IPv4-mapped loopback. */
export function isLoopbackAddress(address: string): boolean {
  const value = stripIpBrackets(address).toLowerCase();
  if (net.isIP(value) === 4) return value.split(".")[0] === "127";
  if (net.isIP(value) === 6) return value === "::1" || /^::ffff:127\./.test(value) || value === "0:0:0:0:0:0:0:1";
  return false;
}

/** 169.254.0.0/16 and fe80::/10: never a Tally server, often a metadata service. */
export function isLinkLocalAddress(address: string): boolean {
  const value = stripIpBrackets(address).toLowerCase();
  if (net.isIP(value) === 4) {
    const [a, b] = value.split(".").map(Number);
    return a === 169 && b === 254;
  }
  if (net.isIP(value) === 6) return /^fe[89ab][0-9a-f]?:/.test(value) || /^::ffff:169\.254\./.test(value);
  return false;
}

const isLoopbackName = (host: string) => host === "localhost" || host.endsWith(".localhost");

/**
 * Loopback targets are the server itself, so they are allowed only when the
 * configuration asks for them:
 *   TALLY_ALLOW_LOOPBACK="true"  allowed;  "false"  refused;
 *   unset: allowed when the TALLY_ENDPOINT environment variable itself points
 *   at loopback (Tally on the same machine) or outside production (local
 *   development against the default http://localhost:9000).
 */
export function loopbackAllowed(): boolean {
  const flag = process.env.TALLY_ALLOW_LOOPBACK?.trim().toLowerCase();
  if (flag === "true") return true;
  if (flag === "false") return false;
  const raw = process.env.TALLY_ENDPOINT?.trim();
  if (raw) {
    try {
      const host = stripIpBrackets(new URL(raw).hostname).toLowerCase();
      if (isLoopbackName(host) || isLoopbackAddress(host)) return true;
    } catch {
      // an unparsable endpoint grants nothing
    }
  }
  return process.env.NODE_ENV !== "production";
}

/** A resolved address Tally traffic may go to: private LAN, never link-local, loopback only when allowed. */
export function isAllowedTallyAddress(address: string): boolean {
  if (!isPrivateLanAddress(address) || isLinkLocalAddress(address)) return false;
  return !isLoopbackAddress(address) || loopbackAllowed();
}

function configuredEndpoint(): URL | null {
  const raw = process.env.TALLY_ENDPOINT || DEFAULT_TALLY_ENDPOINT;
  try {
    const url = new URL(raw);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

/** Validate the endpoint shape and restrict host/port to the private LAN. */
export function assertAllowedTallyEndpoint(endpoint: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    throw new ApiError(400, "Invalid Tally endpoint URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ApiError(400, "Tally endpoint must use http or https");
  }
  if (parsed.username || parsed.password) {
    throw new ApiError(400, "Tally endpoint must not contain credentials");
  }

  const host = stripIpBrackets(parsed.hostname).toLowerCase();
  const configured = configuredEndpoint();
  const configuredHost = configured ? stripIpBrackets(configured.hostname).toLowerCase() : null;
  const allowedPort = configured ? configured.port || (configured.protocol === "https:" ? "443" : "80") : "9000";
  const endpointPort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const isLiteral = net.isIP(host) !== 0;
  const isLocalName = host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local");
  const isConfigured = configured && host === configuredHost && parsed.protocol === configured.protocol;

  if (isLiteral && !isAllowedTallyAddress(host)) {
    throw new ApiError(400, "Tally sync is restricted to the local network or the configured Tally server");
  }
  if (!isLiteral && isLoopbackName(host) && !loopbackAllowed()) {
    throw new ApiError(400, "Tally on this server (localhost) is not enabled; set TALLY_ALLOW_LOOPBACK=true or use the Tally machine's LAN address");
  }
  if (endpointPort !== allowedPort || (!isLiteral && !isLocalName && !isConfigured)) {
    throw new ApiError(400, `Tally sync must target the configured Tally port (${allowedPort})`);
  }
  return parsed;
}

export interface ResolvedTallyEndpoint {
  url: string;
  httpAgent: http.Agent;
  httpsAgent: https.Agent;
}

/**
 * Resolve the hostname once and pin both validation and connection to the
 * first address that passed the private-LAN check (DNS-rebinding defence).
 */
export async function resolveAllowedTallyEndpoint(endpoint: string): Promise<ResolvedTallyEndpoint> {
  const url = assertAllowedTallyEndpoint(endpoint);
  const hostname = stripIpBrackets(url.hostname).toLowerCase();

  let addresses: { address: string; family: number }[];
  if (net.isIP(hostname)) {
    if (!isAllowedTallyAddress(hostname)) {
      throw new ApiError(400, "Tally sync is restricted to the local network or the configured Tally server");
    }
    addresses = [{ address: hostname, family: net.isIP(hostname) }];
  } else {
    try {
      addresses = await dns.lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new ApiError(400, "Tally hostname could not be resolved");
    }
    if (!addresses.length || addresses.some((a) => !isAllowedTallyAddress(a.address))) {
      throw new ApiError(400, "Tally hostname must resolve only to private LAN addresses");
    }
  }

  const pinned = addresses[0];
  // Never delegate the socket lookup back to the system resolver — always
  // answer with the validated address, whatever DNS says later. Typed as the
  // socket lookup signature Node actually calls, so the agents type-check
  // without casts.
  const lookup: LookupFunction = (host, options, cb) => {
    if (stripIpBrackets(host).toLowerCase() !== hostname) {
      // The socket type requires an address even on the error path; callers
      // branch on `err` first, so the placeholder is never used.
      cb(new Error("Unexpected hostname while connecting to Tally"), "", 0);
      return;
    }
    if (options.all) {
      cb(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }
    cb(null, pinned.address, pinned.family);
  };

  return {
    url: url.toString(),
    httpAgent: new http.Agent({ lookup, keepAlive: false }),
    httpsAgent: new https.Agent({ lookup, keepAlive: false }),
  };
}

/** POST the body with the pinned agent; reject oversized replies rather than parsing a truncated success. */
function rawPost(url: URL, body: string, agent: http.Agent | https.Agent, timeoutMs: number): Promise<{ status: number; text: string }> {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/xml", "Content-Length": Buffer.byteLength(body, "utf8") },
        agent,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let bytes = 0;
        res.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (bytes > MAX_TALLY_RESPONSE_BYTES) {
            res.destroy(new Error("Tally response exceeded the 256 KB safety limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", reject);
      },
    );
    // Socket timeout alone is an inactivity timeout; enforce an absolute
    // deadline so a slow streaming peer cannot outlive reconciliation grace.
    const deadline = setTimeout(() => req.destroy(new Error("Tally request timed out")), timeoutMs);
    req.on("close", () => clearTimeout(deadline));
    req.on("timeout", () => {
      req.destroy(new Error("Tally request timed out"));
    });
    req.on("error", reject);
    req.write(body, "utf8");
    req.end();
  });
}

/**
 * POST the XML payload to Tally and interpret the reply. An HTTP 200 is not
 * proof of a successful import — LINEERROR / nonzero ERRORS in the reply are
 * surfaced as a 502 so the operator checks the Tally import log.
 */
export async function postTallyXml(endpoint: string, data: string): Promise<{ ok: boolean; status: number; body: string }> {
  if (Buffer.byteLength(data, "utf8") > MAX_TALLY_XML_BYTES) {
    throw new ApiError(400, "Tally XML is larger than 5 MB — export smaller date ranges");
  }
  // Bound DNS resolution as well as the HTTP request. On DNS timeout no
  // request is started later, even if the resolver eventually completes.
  let dnsTimer: ReturnType<typeof setTimeout> | undefined;
  let resolved: ResolvedTallyEndpoint;
  try {
    resolved = await Promise.race([
      resolveAllowedTallyEndpoint(endpoint),
      new Promise<never>((_, reject) => { dnsTimer = setTimeout(() => reject(new ApiError(502, "Tally DNS resolution timed out")), 30_000); }),
    ]);
  } finally {
    if (dnsTimer) clearTimeout(dnsTimer);
  }
  const agent = resolved.url.startsWith("https:") ? resolved.httpsAgent : resolved.httpAgent;

  try {
    const { status, text } = await rawPost(new URL(resolved.url), data, agent, 30_000);
    // A redirect is never followed (it could point anywhere) and is not a reply from Tally.
    if (status >= 300 && status < 400) return { ok: false, status, body: "" };
    return { ok: status >= 200 && status < 300 && !tallyReplyHasErrors(text), status, body: text };
  } catch (err) {
    // The low-level reason (refused, reset, timeout, TLS) stays in the server
    // log: echoing it would turn the endpoint into a LAN port scanner.
    logError("tally", err);
    throw new ApiError(502, TALLY_UNREACHABLE);
  } finally {
    resolved.httpAgent.destroy();
    resolved.httpsAgent.destroy();
  }
}

/**
 * Lightweight connection test used by the Tally status card: is anything
 * listening on the configured host:port? Name resolution reuses the same
 * private-LAN restrictions as sync.
 */
export async function checkTallyPort(endpoint: string): Promise<{ reachable: boolean; address?: string; detail: string }> {
  let parsed: URL;
  try {
    parsed = assertAllowedTallyEndpoint(endpoint);
  } catch (err) {
    return { reachable: false, detail: err instanceof Error ? err.message : "Invalid endpoint" };
  }
  const hostname = stripIpBrackets(parsed.hostname).toLowerCase();
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));

  let address: string;
  if (net.isIP(hostname)) {
    if (!isAllowedTallyAddress(hostname)) return { reachable: false, detail: "Only private LAN addresses are allowed" };
    address = hostname;
  } else {
    try {
      const all = await dns.lookup(hostname, { all: true, verbatim: true });
      if (!all.length || all.some((a) => !isAllowedTallyAddress(a.address))) {
        return { reachable: false, detail: "Hostname must resolve only to private LAN addresses" };
      }
      address = all[0].address;
    } catch {
      return { reachable: false, detail: "Hostname could not be resolved" };
    }
  }

  return new Promise((resolve) => {
    const socket = net.connect({ host: address, port, timeout: 3000 });
    socket.on("connect", () => {
      socket.destroy();
      resolve({ reachable: true, address, detail: `Tally XML server is listening on ${address}:${port}` });
    });
    socket.on("timeout", () => {
      socket.destroy();
      resolve({ reachable: false, address, detail: `No listener on ${address}:${port} (is Tally running with its XML server enabled?)` });
    });
    socket.on("error", (err) => {
      socket.destroy();
      logError("tally", err);
      resolve({ reachable: false, address, detail: `Connection to ${address}:${port} failed (is Tally running with its XML server enabled?)` });
    });
  });
}
