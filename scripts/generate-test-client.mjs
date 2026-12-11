// Generate an isolated, JavaScript-engine Prisma client for database-backed
// route tests. Production continues to use the normal native-engine client.
import { readFile, writeFile, mkdir, rm } from "node:fs/promises";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const dir = resolve(root, "node_modules/.prisma");
const schemaPath = resolve(dir, "route-test-schema.prisma");
const output = resolve(dir, "route-test-client");
const schema = await readFile(resolve(root, "prisma/schema.prisma"), "utf8");
const modified = schema.replace('provider = "prisma-client-js"', `provider = "prisma-client-js"\n  engineType = "client"\n  output = ${JSON.stringify(output)}`);
if (schema === modified) throw new Error("Prisma generator not found");
await mkdir(dir, { recursive: true });
await writeFile(schemaPath, modified);
try {
  const result = spawnSync(process.execPath, [resolve(root, "node_modules/prisma/build/index.js"), "generate", "--schema", schemaPath], {
    cwd: root, stdio: "inherit", env: { ...process.env, PRISMA_GENERATE_SKIP_AUTOINSTALL: "1" },
  });
  if (result.status !== 0) process.exitCode = result.status ?? 1;
} finally {
  await rm(schemaPath, { force: true });
}
