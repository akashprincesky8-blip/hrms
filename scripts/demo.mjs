/**
 * Nypun HRMS zero-setup demo
 * Boots an embedded PostgreSQL, pushes the schema, seeds a demo
 * manufacturing company with 30 days of attendance data, and starts
 * the Next.js dev server. No Docker or external database needed.
 *
 *   npm run demo              # next dev (hot reload)
 *   npm run demo -- --prod    # next build + next start (fast; for demos/recordings)
 *   npm run demo -- --prod --skip-build   # next start on an existing build (CI)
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

function ensureEmbeddedPostgres() {
  try {
    return require("embedded-postgres").default;
  } catch {
    console.error("embedded-postgres is missing. Run npm ci before npm run demo.");
    process.exit(1);
  }
}

async function main() {
  const EmbeddedPostgres = ensureEmbeddedPostgres();
  const dataDir = path.join(root, ".embedded-pg", "data");

  const pg = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: "nupurhrms",
    password: "nupurhrms",
    port: 55432,
    persistent: true,
  });

  if (!fs.existsSync(dataDir)) {
    console.log("🗄  Initialising embedded PostgreSQL...");
    await pg.initialise();
  }
  await pg.start();
  try {
    await pg.createDatabase("nupurhrms");
  } catch {
    /* already exists */
  }
  console.log("✅ Embedded PostgreSQL running on port 55432");

  process.env.DATABASE_URL = "postgresql://nupurhrms:nupurhrms@localhost:55432/nupurhrms?schema=public";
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
      await pg.stop();
      process.exit(generate.status ?? 1);
    }
    console.warn("⚠  Could not regenerate the Prisma client (another server is probably running) — using the existing one.");
  }

  console.log("📋 Applying database migrations...");
  const migrate = spawnSync(process.execPath, binArgs("prisma", ["migrate", "deploy"]), { stdio: "inherit", cwd: root, env: process.env });
  if (migrate.status !== 0) {
    if (migrate.error) console.error(migrate.error);
    await pg.stop();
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
    await pg.stop();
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
    if (build.status !== 0) {
      await pg.stop();
      process.exit(build.status ?? 1);
    }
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
    pg.stop().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  dev.on("exit", (code) => {
    pg.stop().finally(() => process.exit(code ?? 0));
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
