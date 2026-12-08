#!/usr/bin/env node
/**
 * Anti-IDE one-click installer / uninstaller for Antigravity
 * Usage:
 *   node install.mjs          # Install to ~/.gemini/config/plugins/fde-workbench
 *   node install.mjs --remove # Uninstall
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const TARGET = join(homedir(), ".gemini", "config", "plugins", "fde-workbench");
const remove = process.argv.includes("--remove");

if (remove) {
  if (existsSync(TARGET)) {
    rmSync(TARGET, { recursive: true, force: true });
    console.log(`[Anti-IDE] Removed plugin from: ${TARGET}`);
  } else {
    console.log(`[Anti-IDE] Plugin not found at: ${TARGET}`);
  }
  process.exit(0);
}

const srcResolved = resolve(HERE);
const dstResolved = resolve(TARGET);

if (srcResolved.toLowerCase() !== dstResolved.toLowerCase()) {
  mkdirSync(dirname(TARGET), { recursive: true });
  cpSync(HERE, TARGET, {
    recursive: true,
    filter: (src) => !src.includes("node_modules") && !src.includes(".git")
  });
  console.log(`[Anti-IDE] Copied plugin files to: ${TARGET}`);
}

console.log("[Anti-IDE] Installing runtime dependencies...");
execSync("npm install --omit=dev --no-audit --no-fund", {
  cwd: TARGET,
  stdio: "inherit"
});

if (!existsSync(join(TARGET, "ui", "dist", "app.html"))) {
  console.log("[Anti-IDE] Building UI bundle...");
  execSync("npm install --no-audit --no-fund && npm run build", {
    cwd: TARGET,
    stdio: "inherit"
  });
}

console.log(`
[Anti-IDE] Installation complete!
  - Side Pane: Click '+' in Antigravity right pane -> "Anti-IDE"
  - Slash Cmd: Type "/wb" in any project conversation to open with active workspace
  - Plugin Dir: ${TARGET}
`);
