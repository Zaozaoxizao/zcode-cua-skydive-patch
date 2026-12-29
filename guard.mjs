// Hidden guardian: fs.watch gives near-instant repair, and a lightweight stat-signature
// poll covers missed events. The poll does NOT spawn a node process unless a watched file
// actually changed, so steady-state overhead is just a few stat calls per minute.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { resolveZcodePaths } from "./zcode-paths.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const installPath = path.join(here, "install.mjs");
const lockPath = path.join(os.tmpdir(), "zcode-cua-skydive-guard.lock");
const home = os.homedir();
const officialCache = path.join(home, ".zcode", "cli", "plugins", "cache", "zcode-plugins-official");
let zcodePaths = null;
try { zcodePaths = resolveZcodePaths(); } catch {}
const helperPath = process.env.ZCODE_CUA_HELPER_PATH || (zcodePaths ? zcodePaths.helperPath : "D:/ZCode/resources/tools/cua-helper/dist/windows-helper.js");
const manifestPath = process.env.ZCODE_CUA_MANIFEST_PATH || (zcodePaths ? zcodePaths.manifestPath : "D:/ZCode/resources/tools/cua-helper/runtime-manifest.json");
const helperDir = path.dirname(helperPath);
const configPath = path.join(home, ".zcode", "cli", "config.json");

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

try {
  const existing = Number((fs.readFileSync(lockPath, "utf8") || "").trim());
  if (existing !== process.pid && pidAlive(existing)) process.exit(0);
} catch {}

fs.writeFileSync(lockPath, String(process.pid), "utf8");

function marketplaceCachePath(pluginName) {
  try {
    const marketPath = path.join(
      home, ".zcode", "cli", "plugins", "marketplaces", "zcode-plugins-official", "marketplace.json",
    );
    const parsed = JSON.parse(fs.readFileSync(marketPath, "utf8"));
    const list = parsed.plugins ?? parsed.items ?? [];
    const entry = list.find((p) => p?.name === pluginName && p?.cachePath);
    if (entry?.cachePath && fs.existsSync(entry.cachePath)) return entry.cachePath;
  } catch {}
  return undefined;
}

function findLatestVersionDir(parent, relCheck) {
  try {
    const dirs = fs.readdirSync(parent, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .filter((name) => fs.existsSync(path.join(parent, name, relCheck)))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return dirs.length > 0 ? path.join(parent, dirs[0]) : undefined;
  } catch {
    return undefined;
  }
}

function discoverTargets() {
  const cuaRoot = marketplaceCachePath("computer-use") ?? findLatestVersionDir(
    path.join(officialCache, "computer-use"),
    path.join("scripts", "computer-use-client.mjs"),
  );
  const hostRoot = marketplaceCachePath("node-repl-host") ?? findLatestVersionDir(
    path.join(officialCache, "node-repl-host"),
    path.join("dist", "mcp", "server.js"),
  );
  return {
    client: cuaRoot ? path.join(cuaRoot, "scripts", "computer-use-client.mjs") : undefined,
    host: hostRoot ? path.join(hostRoot, "dist", "mcp", "server.js") : undefined,
  };
}

let targets = discoverTargets();

function fileSig(file) {
  if (!file) return "missing";
  try {
    const s = fs.statSync(file);
    return `${file}|${s.mtimeMs}|${s.size}`;
  } catch {
    return `${file}|missing`;
  }
}

function configHookPresent() {
  try {
    const text = fs.readFileSync(configPath, "utf8");
    const parsed = JSON.parse(text);
    return parsed?.hooks?.enabled === true && text.includes("--ensure");
  } catch {
    return false;
  }
}

function snapshot() {
  if (!targets.client || !fs.existsSync(targets.client) || !targets.host || !fs.existsSync(targets.host)) {
    targets = discoverTargets();
  }
  return [
    targets.client, targets.host, helperPath, manifestPath, configPath,
  ].map(fileSig).concat(`hook:${configHookPresent()}`).join("\n");
}

function ensure() {
  try {
    execFileSync(process.execPath, [installPath, "--ensure"], {
      stdio: "ignore",
      timeout: 30000,
      windowsHide: true,
    });
  } catch {}
}

let lastSnapshot = "";

function repairIfChanged() {
  const current = snapshot();
  if (current === lastSnapshot) return;
  ensure();
  lastSnapshot = snapshot();
}

// Startup: repair anything stale, then record the baseline signature.
ensure();
lastSnapshot = snapshot();

// Fast path: file events are debounced, then repaired unconditionally (fs.watch only fires
// on real changes, and unconditional repair avoids missing a write that races a repair).
let pending = null;
function scheduleCheck() {
  if (pending) return;
  pending = setTimeout(() => {
    pending = null;
    ensure();
    lastSnapshot = snapshot();
  }, 300);
  pending.unref?.();
}
const watchTargets = [
  [path.join(officialCache, "computer-use"), true],
  [path.join(officialCache, "node-repl-host"), true],
  [helperDir, true],
  [path.join(home, ".zcode", "cua-skydive"), false],
  // Non-recursive: only notices config.json changes, avoiding log/db/session churn.
  [path.join(home, ".zcode", "cli"), false],
];
for (const [target, recursive] of watchTargets) {
  try {
    const watcher = fs.watch(target, { recursive }, scheduleCheck);
    watcher.on("error", () => {});
  } catch {}
}

// Fallback poll: stat-only in the steady state; spawns --ensure only on a real change.
setInterval(repairIfChanged, 60000);

process.on("exit", () => {
  try {
    if (Number((fs.readFileSync(lockPath, "utf8") || "").trim()) === process.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {}
});
