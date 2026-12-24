// Make sure the generated Prisma client matches prisma/schema.prisma before the
// test suite runs. Database-backed tests use the normal client against a
// throw-away MySQL database (tests/helpers/test-db.ts), so a stale client
// (e.g. generated before a schema change) would fail in confusing ways.
//
// Generating is skipped when the client already matches: on Windows a running
// Next server or test worker keeps the query-engine DLL locked, and a needless
// `prisma generate` would then fail with EPERM.
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const schemaPath = resolve(root, "prisma/schema.prisma");
const generatedSchema = resolve(root, "node_modules/.prisma/client/schema.prisma");

const normalise = (text) => text.replace(/\r\n/g, "\n").trim();
const wanted = normalise(await readFile(schemaPath, "utf8"));
const current = await readFile(generatedSchema, "utf8").then(normalise, () => null);

if (current === wanted) {
  console.log("Prisma client is up to date.");
} else {
  console.log("Prisma client is missing or stale: running prisma generate...");
  const result = spawnSync(process.execPath, [resolve(root, "node_modules/prisma/build/index.js"), "generate", "--schema", schemaPath], {
    cwd: root, stdio: "inherit", env: { ...process.env, PRISMA_GENERATE_SKIP_AUTOINSTALL: "1" },
  });
  if (result.status !== 0) {
    console.error("prisma generate failed. If another Node process (next dev, a test run) holds the query engine, stop it and retry.");
    process.exitCode = result.status ?? 1;
  }
}
