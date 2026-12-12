// Runs Vitest with a normalised working directory.
// On Windows a shell can hand Node a lower-case drive ("c:\\...") while module
// paths resolve as "C:\\..."; Vitest 4 then loads its own modules twice and
// every suite fails with "Cannot read properties of undefined (reading
// 'config')". Starting it from the upper-case spelling avoids that.
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const cwd = process.cwd().replace(/^[a-z]:/, (drive) => drive.toUpperCase());
const require = createRequire(path.join(cwd, "package.json"));
const pkg = require("vitest/package.json");
const bin = path.join(path.dirname(require.resolve("vitest/package.json")), typeof pkg.bin === "string" ? pkg.bin : pkg.bin.vitest);
const child = spawn(process.execPath, [bin, ...process.argv.slice(2)], { cwd, stdio: "inherit", env: process.env });
child.on("exit", (code, signal) => process.exit(signal ? 1 : (code ?? 1)));
