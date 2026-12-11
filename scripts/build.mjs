import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const distDir = resolve(rootDir, "dist");
const tscBin = resolve(rootDir, "node_modules", ".bin", "tsc");

rmSync(distDir, { recursive: true, force: true });

execFileSync(tscBin, ["-p", resolve(rootDir, "tsconfig.esm.json")], {
  cwd: rootDir,
  stdio: "inherit",
});

execFileSync(tscBin, ["-p", resolve(rootDir, "tsconfig.cjs.json")], {
  cwd: rootDir,
  stdio: "inherit",
});

mkdirSync(resolve(distDir, "esm"), { recursive: true });
mkdirSync(resolve(distDir, "cjs"), { recursive: true });

writeFileSync(
  resolve(distDir, "esm", "package.json"),
  JSON.stringify({ type: "module" }, null, 2) + "\n",
);
writeFileSync(
  resolve(distDir, "cjs", "package.json"),
  JSON.stringify({ type: "commonjs" }, null, 2) + "\n",
);

chmodSync(resolve(rootDir, "bin", "inboxfound.mjs"), 0o755);
