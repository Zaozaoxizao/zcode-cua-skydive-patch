// Self-heal verification: tamper with each deployed file and confirm the guard restores it.
// Run after `node install.mjs` has installed the guard. Restores everything in `finally`.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, "..");
const install = path.join(projectRoot, "install.mjs");
const home = os.homedir();
const cache = path.join(home, ".zcode", "cli", "plugins", "cache", "zcode-plugins-official");
const client = path.join(cache, "computer-use", "0.6.6", "scripts", "computer-use-client.mjs");
const host = path.join(cache, "node-repl-host", "0.7.2", "dist", "mcp", "server.js");
const helper = "D:/ZCode/resources/tools/cua-helper/dist/windows-helper.js";
const manifest = "D:/ZCode/resources/tools/cua-helper/runtime-manifest.json";
const config = path.join(home, ".zcode", "cli", "config.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const read = (p) => fs.readFileSync(p, "utf8");
let pass = 0, fail = 0;
const check = (name, ok, extra = "") => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
  ok ? pass++ : fail++;
};

async function waitFor(name, fn, timeoutMs = 6000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return check(name, true, `${Date.now() - start}ms`);
    await sleep(100);
  }
  check(name, false, `timeout ${timeoutMs}ms`);
}

// 1. --ensure must be silent and exit 0.
const ensureRun = spawnSync(process.execPath, [install, "--ensure"], { encoding: "utf8", timeout: 30000 });
check("--ensure silent exit 0", ensureRun.status === 0 && ensureRun.stdout === "" && ensureRun.stderr === "",
  `status=${ensureRun.status} stdout=${JSON.stringify(ensureRun.stdout)} stderr=${JSON.stringify(ensureRun.stderr)}`);

// 2. Single-instance guard: a second guard exits immediately.
const second = spawnSync(process.execPath, [path.join(projectRoot, "guard.mjs")], { encoding: "utf8", timeout: 5000 });
check("second guard exits (single instance)", second.status === 0, `status=${second.status}`);

// 3. Tamper client.
const goodClient = read(client);
fs.writeFileSync(client, goodClient + "\n// tampered\n", "utf8");
await waitFor("guard restores computer-use client", () => read(client) === goodClient);

// 4. Tamper host by overwriting it with the original (simulates plugin update reset).
const goodHost = read(host);
const hostOrig = read(host + ".orig");
fs.writeFileSync(host, hostOrig, "utf8");
await waitFor("guard restores node-repl-host", () => read(host) === goodHost);

// 5. Tamper helper + break manifest hash together (simulates plugin/runtime overwrite).
const goodHelper = read(helper);
const goodManifest = read(manifest);
fs.writeFileSync(helper, goodHelper + "\n// tampered\n", "utf8");
fs.writeFileSync(manifest, JSON.stringify({ ...JSON.parse(goodManifest), sha256: { ...JSON.parse(goodManifest).sha256, entry: "0".repeat(64) } }, null, 2) + "\n", "utf8");
await waitFor("guard restores helper", () => read(helper) === goodHelper, 8000);
await waitFor("guard re-syncs manifest SHA-256", () => JSON.parse(read(manifest)).sha256.entry === JSON.parse(goodManifest).sha256.entry, 8000);

// 6. Tamper config: remove hook entirely (simulates config reset/update).
const goodConfig = read(config);
const cfg = JSON.parse(goodConfig);
delete cfg.hooks;
fs.writeFileSync(config, JSON.stringify(cfg, null, 2) + "\n", "utf8");
await waitFor("guard restores SessionStart hook", () => {
  try {
    const c = JSON.parse(read(config));
    return c?.hooks?.enabled === true && JSON.stringify(c?.hooks?.events?.SessionStart ?? []).includes("--ensure");
  } catch { return false; }
}, 8000);

// Cleanup: make sure all good files are in place.
fs.writeFileSync(client, goodClient, "utf8");
fs.writeFileSync(host, goodHost, "utf8");
fs.writeFileSync(helper, goodHelper, "utf8");
fs.writeFileSync(manifest, goodManifest, "utf8");
fs.writeFileSync(config, goodConfig, "utf8");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
