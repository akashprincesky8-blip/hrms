/**
 * Nypun HRMS zero-setup demo
 * Uses a local MySQL server (8.0.16+): creates the demo database if it is
 * missing, applies the migrations, seeds a demo manufacturing company with
 * 30 days of attendance data, and starts Next.js.
 *
 *   npm run demo              # next dev (hot reload)
 *   npm run demo -- --prod    # next build + next start (fast; for demos/recordings)
 *   npm run demo -- --prod --skip-build   # next start on an existing build (CI)
 *
 * DATABASE_URL defaults to mysql://root:root@127.0.0.1:3306/hrms_demo. Only
 * that URL's database is created (CREATE DATABASE IF NOT EXISTS); nothing
 * else on the server is touched. The demo seed wipes and re-creates its own
 * demo rows, so point it at a throwaway database.
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const root = process.cwd();

/**
 * Resolve a dependency's CLI entry point and run it with the current Node
 * binary. Spawning "npx" directly fails on Windows (npx is a .cmd shim that
 * Node will not execute without a shell), so this stays shell-free and
 * cross-platform.
 */
function binArgs(pkg, args) {
  const manifest = require(`${pkg}/package.json`);
  const rel = typeof manifest.bin === "string" ? manifest.bin : manifest.bin[pkg];
  return [path.join(path.dirname(require.resolve(`${pkg}/package.json`)), rel), ...args];
}

const DEFAULT_DATABASE_URL = "mysql://root:root@127.0.0.1:3306/hrms_demo";

/** Create the URL's database if it does not exist yet (nothing else). */
async function ensureDatabase(databaseUrl) {
  let mysql;
  try {
    mysql = require("mysql2/promise");
  } catch {
    console.error("mysql2 is missing. Run npm ci before npm run demo.");
    process.exit(1);
  }
  const url = new URL(databaseUrl);
  if (url.protocol !== "mysql:") {
    console.error(`DATABASE_URL must be a mysql:// URL (got ${url.protocol}//).`);
    process.exit(1);
  }
  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!/^[A-Za-z0-9_]{1,64}$/.test(database)) {
    console.error(`DATABASE_URL needs a database name of letters, digits and _ (got "${database}").`);
    process.exit(1);
  }
  const server = new URL(url);
  server.pathname = "/";
  const connection = await mysql.createConnection({ uri: server.toString() }).catch((error) => {
    console.error(`Cannot reach MySQL at ${url.hostname}:${url.port || 3306} (${error.code || error.message}). Start MySQL 8.0.16+ or set DATABASE_URL.`);
    process.exit(1);
  });
  try {
    await connection.query(`CREATE DATABASE IF NOT EXISTS \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await connection.end();
  }
  return database;
}

async function main() {
  process.env.DATABASE_URL ||= DEFAULT_DATABASE_URL;
  const database = await ensureDatabase(process.env.DATABASE_URL);
  const where = new URL(process.env.DATABASE_URL);
  console.log(`✅ MySQL database "${database}" ready on ${where.hostname}:${where.port || 3306}`);
  process.env.SESSION_SECRET ||= "demo-secret-not-for-production";

  // Install scripts may be skipped (npm allowScripts / --ignore-scripts), so
  // generate the Prisma client explicitly before anything imports it.
  console.log("🧬 Generating Prisma client...");
  const generate = spawnSync(process.execPath, binArgs("prisma", ["generate"]), { stdio: "inherit", cwd: root, env: process.env });
  if (generate.status !== 0) {
    // Another running Next server (e.g. a plain `next dev`) keeps the query
    // engine DLL locked on Windows, so regenerating fails with EPERM. An
    // already generated client is fine to use.
    const generated = fs.existsSync(path.join(root, "node_modules", ".prisma", "client", "index.js"));
    if (!generated) {
      if (generate.error) console.error(generate.error);
      process.exit(generate.status ?? 1);
    }
    console.warn("⚠  Could not regenerate the Prisma client (another server is probably running) — using the existing one.");
  }

  console.log("📋 Applying database migrations...");
  const migrate = spawnSync(process.execPath, binArgs("prisma", ["migrate", "deploy"]), { stdio: "inherit", cwd: root, env: process.env });
  if (migrate.status !== 0) {
    if (migrate.error) console.error(migrate.error);
    process.exit(migrate.status ?? 1);
  }

  // PWA icons (reproducible, no binary assets in git)
  const iconsDir = path.join(root, "public", "icons");
  if (!fs.existsSync(path.join(iconsDir, "icon-192.png"))) {
    spawnSync(process.execPath, ["scripts/make-icons.mjs"], { stdio: "inherit", cwd: root });
  }
  // Face-recognition models + vendor bundle (gitignored build artifacts that
  // `predev`/`prebuild` normally copy; the demo starts Next directly).
  if (!fs.existsSync(path.join(root, "public", "vendor", "face-api.esm.js"))) {
    spawnSync(process.execPath, ["scripts/copy-face-assets.mjs"], { stdio: "inherit", cwd: root });
  }

  console.log("🌱 Seeding demo data...");
  const seed = spawnSync(process.execPath, binArgs("tsx", ["prisma/seed.ts"]), { stdio: "inherit", cwd: root, env: process.env });
  if (seed.status !== 0) {
    if (seed.error) console.error(seed.error);
    process.exit(seed.status ?? 1);
  }

  console.log(`\n🚀 Starting Nypun HRMS on http://localhost:${process.env.PORT || 3000}\n`);
  console.log("   Sign in: admin@nypunhrms.dev / Admin@123  (Admin)");
  console.log("            hr@nypunhrms.dev / Hr@123        (HR)");
  console.log("            worker1@nypunhrms.dev / Worker@123 (Employee)\n");

  const prod = process.argv.includes("--prod");
  // `--skip-build` reuses an existing `.next` production build (CI builds once).
  const skipBuild = process.argv.includes("--skip-build") && fs.existsSync(path.join(root, ".next", "BUILD_ID"));
  if (prod && !skipBuild) {
    console.log("🏗  Building a production bundle (npm run demo -- --prod)...");
    const build = spawnSync(process.execPath, binArgs("next", ["build"]), { stdio: "inherit", cwd: root, env: { ...process.env, NODE_ENV: "production" } });
    if (build.status !== 0) process.exit(build.status ?? 1);
  }
  // Production mode refuses short/default session secrets, so a prod demo
  // gets a random per-run secret (sessions reset when the demo restarts).
  // It is for speed only — the seeded passwords make it unfit for real use.
  // Production passkeys fail closed without WEBAUTHN_RP_ID; the demo (and the
  // CI e2e run) is served on localhost, so that is its relying party.
  const serverEnv = prod
    ? {
        ...process.env,
        NODE_ENV: "production",
        SESSION_SECRET: process.env.SESSION_SECRET?.length >= 32 ? process.env.SESSION_SECRET : randomBytes(48).toString("base64"),
        WEBAUTHN_RP_ID: process.env.WEBAUTHN_RP_ID || "localhost",
        // With an rpID set the expected origin defaults to https://<rpID>; the demo is plain http.
        WEBAUTHN_ORIGIN: process.env.WEBAUTHN_ORIGIN || (process.env.WEBAUTHN_RP_ID ? undefined : `http://localhost:${process.env.PORT || 3000}`),
        // The demo runs next to a local Tally (localhost:9000), which production
        // mode otherwise refuses as a loopback target.
        TALLY_ALLOW_LOOPBACK: process.env.TALLY_ALLOW_LOOPBACK || "true",
      }
    : process.env;
  const dev = spawn(process.execPath, binArgs("next", [prod ? "start" : "dev"]), { stdio: "inherit", cwd: root, env: serverEnv });

  const shutdown = () => {
    dev.kill();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  dev.on("exit", (code) => process.exit(code ?? 0));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
