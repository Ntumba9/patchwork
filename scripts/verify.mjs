// Checks the toolchain, builds, typechecks and runs every test. Exits non-zero on the first failure.
import { execFileSync, spawnSync } from "node:child_process";

const need = [
  ["node", ["--version"], /v(\d+)/, 22],
  ["git", ["--version"], /version (\d+)\.(\d+)/, 2],
  ["python3", ["--version"], /Python (\d+)\.(\d+)/, 3],
];
for (const [cmd, args, re, min] of need) {
  let out;
  try {
    out = execFileSync(cmd, args, { encoding: "utf8" });
  } catch {
    fail(`${cmd} is not installed`);
  }
  const major = Number(re.exec(out)?.[1] ?? 0);
  if (major < min) fail(`${cmd} ${min}+ required, found: ${out.trim()}`);
  console.log(`ok  ${out.trim()}`);
}
for (const script of ["build", "typecheck", "test"]) {
  console.log(`\n> npm run ${script}`);
  const r = spawnSync("npm", ["run", script], { stdio: "inherit" });
  if (r.status !== 0) fail(`npm run ${script} failed`);
}
console.log("\nverify passed");

function fail(msg) {
  console.error(`verify failed: ${msg}`);
  process.exit(1);
}
