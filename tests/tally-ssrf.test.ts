import { afterEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import {
  TALLY_UNREACHABLE, assertAllowedTallyEndpoint, checkTallyPort, isAllowedTallyAddress, isLinkLocalAddress, isLoopbackAddress, loopbackAllowed, postTallyXml,
} from "../src/lib/tally-client";

const saved = { endpoint: process.env.TALLY_ENDPOINT, flag: process.env.TALLY_ALLOW_LOOPBACK, env: process.env.NODE_ENV };
const setEnv = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
afterEach(() => {
  setEnv("TALLY_ENDPOINT", saved.endpoint);
  setEnv("TALLY_ALLOW_LOOPBACK", saved.flag);
  setEnv("NODE_ENV", saved.env);
});

describe("Tally SSRF guard (audit L2)", () => {
  it("never allows link-local / metadata addresses", () => {
    for (const address of ["169.254.169.254", "169.254.0.1", "fe80::1", "::ffff:169.254.169.254"]) {
      expect(isLinkLocalAddress(address) || !isAllowedTallyAddress(address)).toBe(true);
      expect(isAllowedTallyAddress(address)).toBe(false);
    }
    expect(() => assertAllowedTallyEndpoint("http://169.254.169.254:9000")).toThrow();
    expect(() => assertAllowedTallyEndpoint("http://[fe80::1]:9000")).toThrow();
    expect(isAllowedTallyAddress("192.168.1.20")).toBe(true);
  });

  it("allows loopback only when the configuration says so", () => {
    expect(isLoopbackAddress("127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::1")).toBe(true);
    setEnv("TALLY_ENDPOINT", undefined);
    setEnv("TALLY_ALLOW_LOOPBACK", undefined);
    setEnv("NODE_ENV", "production");
    expect(loopbackAllowed()).toBe(false);
    expect(isAllowedTallyAddress("127.0.0.1")).toBe(false);
    expect(() => assertAllowedTallyEndpoint("http://localhost:9000")).toThrow(/localhost/);
    expect(() => assertAllowedTallyEndpoint("http://127.0.0.1:9000")).toThrow();
    // LAN Tally still works in production.
    expect(assertAllowedTallyEndpoint("http://192.168.1.20:9000").hostname).toBe("192.168.1.20");
    setEnv("TALLY_ALLOW_LOOPBACK", "true");
    expect(assertAllowedTallyEndpoint("http://localhost:9000").hostname).toBe("localhost");
    setEnv("TALLY_ALLOW_LOOPBACK", undefined);
    setEnv("TALLY_ENDPOINT", "http://127.0.0.1:9000"); // Tally on the same machine, configured explicitly
    expect(loopbackAllowed()).toBe(true);
    setEnv("TALLY_ALLOW_LOOPBACK", "false");
    expect(loopbackAllowed()).toBe(false);
    setEnv("TALLY_ALLOW_LOOPBACK", undefined);
    setEnv("TALLY_ENDPOINT", undefined);
    setEnv("NODE_ENV", "development"); // local development keeps the default localhost:9000
    expect(loopbackAllowed()).toBe(true);
  });

  it("does not follow a redirect to another host, and failures do not leak network details", async () => {
    let elsewhere = 0;
    const other = http.createServer((_req, res) => { elsewhere++; res.end("<ENVELOPE><CREATED>1</CREATED></ENVELOPE>"); });
    await new Promise<void>((resolve) => other.listen(0, "127.0.0.1", resolve));
    const otherPort = (other.address() as AddressInfo).port;
    const tally = http.createServer((_req, res) => { res.writeHead(302, { Location: `http://127.0.0.1:${otherPort}/` }); res.end(); });
    await new Promise<void>((resolve) => tally.listen(0, "127.0.0.1", resolve));
    const port = (tally.address() as AddressInfo).port;
    try {
      setEnv("TALLY_ENDPOINT", `http://127.0.0.1:${port}`);
      const reply = await postTallyXml(`http://127.0.0.1:${port}`, "<ENVELOPE/>");
      expect(reply).toMatchObject({ ok: false, status: 302, body: "" });
      expect(elsewhere).toBe(0);

      // Nothing listening: one generic message, no ECONNREFUSED / address echo.
      await new Promise<void>((resolve) => tally.close(() => resolve()));
      const error = await postTallyXml(`http://127.0.0.1:${port}`, "<ENVELOPE/>").catch((e: Error) => e);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toBe(TALLY_UNREACHABLE);
      const status = await checkTallyPort(`http://127.0.0.1:${port}`);
      expect(status.reachable).toBe(false);
      expect(status.detail).not.toMatch(/ECONNREFUSED|connect /);
    } finally {
      tally.close();
      other.close();
    }
  });
});
