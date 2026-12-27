import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { middleware } from "../src/middleware";
import { startTestDb, type TestDb } from "./helpers/test-db";

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, jar: new Map<string, string>(), terminal: false }));
vi.mock("@/lib/db", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: (name: string) => state.jar.has(name) ? { value: state.jar.get(name) } : undefined }),
  // The shared terminal page (/attendance-app) marks its API calls with this header.
  headers: async () => new Headers(state.terminal ? { "x-nypun-terminal": "1" } : {}),
}));
// Do not mock auth: real JWTs, cookie selection, DB refresh and requireAuth.
import { getFreshSession, getPunchSession, SESSION_COOKIE, TERMINAL_COOKIE, signSession, signTerminalChallenge, verifySessionToken } from "../src/lib/auth";
import { requireAuth } from "../src/lib/api";
import { sessionSecret } from "../src/lib/session-secret";

let t: TestDb;
beforeAll(async () => {
  t = await startTestDb("session-boundary");
  const client = await t.connect();
  await client.query(`INSERT INTO Company (id,name,code,updatedAt) VALUES ('c','Company','C',now());
    INSERT INTO User (id,email,passwordHash,companyId,role,updatedAt) VALUES ('u','admin@example.test','x','c','ADMIN',now());`);
  state.db = t.db;
}, 120_000);
afterAll(async () => {
  await t?.stop();
});
beforeEach(async () => {
  state.jar.clear();
  state.terminal = false;
  // Terminal sessions live only while the PIN they were opened with does.
  await state.db.user.update({where:{id:"u"},data:{isActive:true,tokenVersion:0,mustChangePassword:false,pinHash:"x",pinSetAt:new Date(Date.now()-3600_000)}});
  await state.db.company.update({where:{id:"c"},data:{isSuspended:false}});
});
const token = (loginMethod: "password" | "code" = "password") => signSession({sub:"u",email:"admin@example.test",role:"ADMIN",companyId:"c",name:"Admin",tokenVersion:0,loginMethod});

describe("real session authorization boundary", () => {
  it("rejects terminal tokens replayed under the normal cookie even for admins", async () => {
    state.jar.set(SESSION_COOKIE, await token("code"));
    expect(await getFreshSession()).toBeNull();
    await expect(requireAuth(["ADMIN"])).rejects.toMatchObject({status:401});
    await expect(requireAuth(undefined,{allowCodeSession:true})).rejects.toMatchObject({status:401});
  });
  it("accepts terminal cookies only on explicitly opted-in APIs", async () => {
    state.terminal = true;
    state.jar.set(TERMINAL_COOKIE, await token("code"));
    await expect(requireAuth()).rejects.toMatchObject({status:401});
    await expect(requireAuth(undefined,{allowCodeSession:true})).resolves.toMatchObject({sub:"u",loginMethod:"code"});
  });
  it("ends terminal sessions when the PIN changes but keeps the web login", async () => {
    state.terminal = true;
    state.jar.set(TERMINAL_COOKIE, await token("code"));
    state.jar.set(SESSION_COOKIE, await token());
    await expect(requireAuth(undefined,{allowCodeSession:true})).resolves.toMatchObject({loginMethod:"code"});
    await state.db.user.update({where:{id:"u"},data:{pinSetAt:new Date(Date.now()+5000)}});
    expect(await getFreshSession(TERMINAL_COOKIE)).toBeNull();
    await expect(requireAuth()).resolves.toMatchObject({sub:"u"});
    await state.db.user.update({where:{id:"u"},data:{pinHash:null,pinSetAt:null}});
    expect(await getFreshSession(TERMINAL_COOKIE)).toBeNull();
  });
  it("rejects password tokens moved to the terminal cookie", async () => {
    state.terminal = true;
    state.jar.set(TERMINAL_COOKIE, await token());
    expect(await getFreshSession(TERMINAL_COOKIE)).toBeNull();
    await expect(requireAuth(undefined,{allowCodeSession:true})).rejects.toMatchObject({status:401});
  });
  it("uses fresh status, suspension and revocation for both token types", async () => {
    for (const method of ["password", "code"] as const) {
      state.jar.clear();
      state.terminal = method === "code";
      state.jar.set(method === "code" ? TERMINAL_COOKIE : SESSION_COOKIE, await token(method));
      const check = () => requireAuth(undefined,{allowCodeSession:method === "code"});
      await expect(check()).resolves.toMatchObject({sub:"u"});
      await state.db.user.update({where:{id:"u"},data:{isActive:false}});
      await expect(check()).rejects.toMatchObject({status:401});
      await state.db.user.update({where:{id:"u"},data:{isActive:true}});
      await state.db.company.update({where:{id:"c"},data:{isSuspended:true}});
      await expect(check()).rejects.toMatchObject({status:401});
      await state.db.company.update({where:{id:"c"},data:{isSuspended:false}});
      await state.db.user.update({where:{id:"u"},data:{tokenVersion:1}});
      await expect(check()).rejects.toMatchObject({status:401});
      await state.db.user.update({where:{id:"u"},data:{tokenVersion:0}});
    }
  });
  it("keeps HRMS pages on the HRMS sign-in when a terminal punch session is open in the same browser", async () => {
    // HR is signed in; a worker then signed in at /attendance-app in another tab.
    const user = await state.db.user.findUniqueOrThrow({ where: { id: "u" } });
    await state.db.user.create({ data: { id: "w", email: "worker@example.test", passwordHash: "x", companyId: "c", role: "EMPLOYEE", pinHash: "x", pinSetAt: user.pinSetAt, mustChangePassword: false } });
    try {
      state.jar.set(SESSION_COOKIE, await token());
      state.jar.set(TERMINAL_COOKIE, await signSession({ sub: "w", email: "worker@example.test", role: "EMPLOYEE", companyId: "c", name: "Worker", tokenVersion: 0, loginMethod: "code" }));
      // A punch API called from an HRMS page (no terminal header) answers for HR...
      await expect(requireAuth(undefined, { allowCodeSession: true })).resolves.toMatchObject({ sub: "u", loginMethod: "password" });
      // ...and only the terminal page's own calls act as the worker.
      state.terminal = true;
      await expect(requireAuth(undefined, { allowCodeSession: true })).resolves.toMatchObject({ sub: "w", loginMethod: "code" });
      // The terminal page's own server render (a navigation, so no header) still shows the worker.
      state.terminal = false;
      await expect(getPunchSession({ terminalPage: true })).resolves.toMatchObject({ sub: "w", loginMethod: "code" });
      await expect(getPunchSession()).resolves.toMatchObject({ sub: "u" });
    } finally {
      await state.db.user.delete({ where: { id: "w" } });
    }
  });
  it("redirects old and terminal cookies to login rather than trapping users on dashboard", async () => {
    const legacy = await new SignJWT({sub:"u",companyId:"c",role:"ADMIN"}).setProtectedHeader({alg:"HS256"}).setExpirationTime("1h").sign(sessionSecret());
    for (const value of [legacy, await token("code")]) {
      const response = await middleware(new NextRequest("http://localhost/dashboard", {headers:{cookie:`${SESSION_COOKIE}=${value}`}}));
      expect(new URL(response.headers.get("location")!).pathname).toBe("/login");
    }
    const response = await middleware(new NextRequest("http://localhost/dashboard", {headers:{cookie:`${SESSION_COOKIE}=${await token()}`}}));
    expect(response.headers.get("location")).toBeNull();
  });
  it("rejects expired, wrong-audience and challenge tokens as sessions", async () => {
    const expired = await new SignJWT({sub:"u",companyId:"c"}).setProtectedHeader({alg:"HS256"}).setAudience("hrms:session").setExpirationTime(1).sign(sessionSecret());
    const wrong = await new SignJWT({sub:"u",companyId:"c",loginMethod:"code"}).setProtectedHeader({alg:"HS256"}).setAudience("hrms:session").setExpirationTime("1h").sign(sessionSecret());
    const challenge = await signTerminalChallenge({employeeId:"e",companyId:"c",exp:Date.now()});
    for (const value of [expired,wrong,challenge]) expect(await verifySessionToken(value)).toBeNull();
  });
});
