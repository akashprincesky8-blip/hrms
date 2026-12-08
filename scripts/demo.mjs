/**
 * NupurHRMS zero-setup demo
 * Boots an embedded PostgreSQL, pushes the schema, seeds a demo
 * manufacturing company with 30 days of attendance data, and starts
 * the Next.js dev server. No Docker or external database needed.
 *
 *   npm run demo
 */
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const require = createRequire(import.meta.url);
const root = process.cwd();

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

  console.log("📋 Applying database migrations...");
  const migrate = spawnSync("npx", ["prisma", "migrate", "deploy"], { stdio: "inherit", cwd: root, env: process.env });
  if (migrate.status !== 0) process.exit(migrate.status ?? 1);

  // PWA icons (reproducible, no binary assets in git)
  const iconsDir = path.join(root, "public", "icons");
  if (!fs.existsSync(path.join(iconsDir, "icon-192.png"))) {
    spawnSync("node", ["scripts/make-icons.mjs"], { stdio: "inherit", cwd: root });
  }

  console.log("🌱 Seeding demo data...");
  const seed = spawnSync("npx", ["tsx", "prisma/seed.ts"], { stdio: "inherit", cwd: root, env: process.env });
  if (seed.status !== 0) {
    process.exit(seed.status ?? 1);
  }

  console.log("\n🚀 Starting NupurHRMS on http://localhost:3000\n");
  console.log("   Sign in: admin@nupurhrms.dev / Admin@123  (Admin)");
  console.log("            hr@nupurhrms.dev / Hr@123        (HR)");
  console.log("            worker1@nupurhrms.dev / Worker@123 (Employee)\n");

  const dev = spawn("npx", ["next", "dev"], { stdio: "inherit", cwd: root, env: process.env });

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
