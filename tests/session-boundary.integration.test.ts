import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { middleware } from "../src/middleware";

const state = vi.hoisted(() => ({ db: null as unknown as PrismaClient, jar: new Map<string, string>() }));
vi.mock("@/lib/db", () => ({ get db() { return state.db; } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (name: string) => state.jar.has(name) ? { value: state.jar.get(name) } : undefined }) }));
// Do not mock auth: real JWTs, cookie selection, DB refresh and requireAuth.
import { getFreshSession, SESSION_COOKIE, TERMINAL_COOKIE, signSession, signTerminalChallenge, verifySessionToken } from "../src/lib/auth";
import { requireAuth } from "../src/lib/api";
import { sessionSecret } from "../src/lib/session-secret";

let pg: EmbeddedPostgres;
let dir: string;
beforeAll(async () => {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  dir = await mkdtemp(join(tmpdir(), "hrms-session-test-"));
  pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
  await pg.initialise(); await pg.start();
  const client = pg.getPgClient(); await client.connect();
  try {
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter(n => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "User" (id,email,"passwordHash","companyId",role,"updatedAt") VALUES ('u','admin@example.test','x','c','ADMIN',now());`);
  } finally { await client.end(); }
  const require = createRequire(import.meta.url);
  const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
  state.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
}, 120_000);
afterAll(async () => {
  await state.db?.$disconnect(); await pg?.stop();
  if (dir) await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  state.jar.clear();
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
    state.jar.set(TERMINAL_COOKIE, await token("code"));
    await expect(requireAuth()).rejects.toMatchObject({status:401});
    await expect(requireAuth(undefined,{allowCodeSession:true})).resolves.toMatchObject({sub:"u",loginMethod:"code"});
  });
  it("ends terminal sessions when the PIN changes but keeps the web login", async () => {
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
    state.jar.set(TERMINAL_COOKIE, await token());
    expect(await getFreshSession(TERMINAL_COOKIE)).toBeNull();
    await expect(requireAuth(undefined,{allowCodeSession:true})).rejects.toMatchObject({status:401});
  });
  it("uses fresh status, suspension and revocation for both token types", async () => {
    for (const method of ["password", "code"] as const) {
      state.jar.clear();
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
