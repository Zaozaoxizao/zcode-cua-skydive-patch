// Install / restore the Skydive-style low-latency patch for ZCode's built-in computer-use.
// Usage:
//   node install.mjs                  apply client + helper + manifest + host + SessionStart hook + guard
//   node install.mjs --ensure         silent self-heal mode (used by SessionStart hook and guard)
//   node install.mjs --restart-helper restart the running Windows CUA helper
//   node install.mjs --status         show status
//   node install.mjs --uninstall      restore originals, remove hook and guard
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolveZcodePaths } from "./zcode-paths.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = new Set(process.argv.slice(2));
let quiet = args.has("--ensure");
const log = (...parts) => {
  if (!quiet) console.log(...parts);
};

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

const VERSION = "0.6.6";
const officialCache = path.join(
  os.homedir(),
  ".zcode", "cli", "plugins", "cache", "zcode-plugins-official",
);
// The marketplace manifest's cachePath is authoritative for what ZCode actually loads;
// fall back to the highest version dir when it is absent/stale.
function marketplaceCachePath(pluginName) {
  try {
    const marketPath = path.join(os.homedir(), ".zcode", "cli", "plugins", "marketplaces", "zcode-plugins-official", "marketplace.json");
    const parsed = JSON.parse(fs.readFileSync(marketPath, "utf8"));
    const list = parsed.plugins ?? parsed.items ?? [];
    const entry = list.find((p) => p?.name === pluginName && p?.cachePath);
    if (entry?.cachePath && fs.existsSync(entry.cachePath)) return entry.cachePath;
  } catch {}
  return undefined;
}
const detectedCuaRoot =
  marketplaceCachePath("computer-use") ??
  findLatestVersionDir(
    path.join(officialCache, "computer-use"),
    path.join("scripts", "computer-use-client.mjs"),
  );
const root = process.env.ZCODE_CUA_PLUGIN_ROOT || detectedCuaRoot || path.join(officialCache, "computer-use", VERSION);
const scriptPath = path.join(root, "scripts", "computer-use-client.mjs");
const backupPath = path.join(root, "scripts", "computer-use-client.mjs.orig");
const srcPath = path.join(here, "src", "computer-use-client.mjs");
const origPath = path.join(here, "orig", "computer-use-client.mjs.orig");

let zcodePaths = null;
let zcodePathsError = null;
try {
  const rootArgIdx = process.argv.indexOf("--zcode-root");
  const zcodeRootArg = rootArgIdx >= 0 ? process.argv[rootArgIdx + 1] : undefined;
  zcodePaths = resolveZcodePaths({ zcodeRoot: zcodeRootArg });
} catch (e) {
  zcodePathsError = e?.message || String(e);
}
const defaultHelperPath = zcodePaths
  ? zcodePaths.helperPath
  : "D:/ZCode/resources/tools/cua-helper/dist/windows-helper.js";
const helperPath = process.env.ZCODE_CUA_HELPER_PATH || defaultHelperPath;
const helperSrcPath = path.join(here, "helper-src", "windows-helper.js");
const helperOrigPath = path.join(here, "helper-orig", "windows-helper.js.orig");
const helperBackupPath = path.join(here, "helper-orig", "windows-helper.js.installed-orig");
// Native WGC frame-stream service (optional companion; helper falls back when absent).
const wgcStreamSrcPath = path.join(here, "bin", "wgc_stream.exe");
const wgcStreamDir = path.join(os.homedir(), ".zcode", "cua-skydive");
const wgcStreamPath = path.join(wgcStreamDir, "wgc_stream.exe");
function wgcStreamHash(file) {
  try { return createHash("sha256").update(fs.readFileSync(file)).digest("hex"); } catch { return undefined; }
}
function wgcStreamNeedsUpdate() {
  if (process.platform !== "win32" || !fs.existsSync(wgcStreamSrcPath)) return false;
  const src = wgcStreamHash(wgcStreamSrcPath);
  return !src || wgcStreamHash(wgcStreamPath) !== src;
}
function installWgcStream() {
  if (process.platform !== "win32" || !fs.existsSync(wgcStreamSrcPath)) return "missing-source";
  try {
    if (!wgcStreamNeedsUpdate()) return "already-present";
    fs.mkdirSync(wgcStreamDir, { recursive: true });
    fs.copyFileSync(wgcStreamSrcPath, wgcStreamPath);
    return "installed";
  } catch (e) {
    return "failed: " + (e?.message || e);
  }
}
// ZCode verifies windows-helper.js against runtime-manifest.json at startup; patching the
// helper changes its SHA-256, so the manifest must be updated or ZCode reports
// "windows helper recipe could not be resolved" and disables Computer Use after restart.
const manifestPath = process.env.ZCODE_CUA_MANIFEST_PATH
  || (zcodePaths ? zcodePaths.manifestPath : path.resolve(path.dirname(helperPath), "..", "runtime-manifest.json"));
const manifestBackupPath = `${manifestPath}.orig`;

const detectedHostRoot =
  marketplaceCachePath("node-repl-host") ??
  findLatestVersionDir(
    path.join(officialCache, "node-repl-host"),
    path.join("dist", "mcp", "server.js"),
  );
const hostPath = process.env.ZCODE_NODE_REPL_HOST_PATH || path.join(
  detectedHostRoot || path.join(officialCache, "node-repl-host", "0.7.2"),
  "dist", "mcp", "server.js",
);
const hostBackupPath = `${hostPath}.orig`;
const HOST_SETTLE_ANCHOR = `  async settleObservation(key, steps) {
    await this.wait(key);`;
const HOST_SETTLE_PATCHED = `  async settleObservation(key, steps) {
    if (steps.skipSettle === true) {
      // Screenshot-only observations (getScreenshot / pixelOnly) intentionally reuse the
      // cached AX tree; host-side fingerprint polling cannot see pixel changes and would
      // waste ~1s. Capture fresh pixels immediately and clear the pending post-action gate.
      const bucket2 = this.bucketFor(key);
      bucket2.pendingActionAt = null;
      bucket2.deadline = 0;
      const value2 = await steps.capture();
      const fingerprint3 = steps.fingerprint(value2);
      if (fingerprint3 !== null) bucket2.fingerprint = fingerprint3;
      return value2;
    }
    await this.wait(key);`;
const HOST_OBSERVE_ANCHOR = `      const result = await settler.settleObservation(settleKey, {
        capture: () => callBroker(deps, "capture_app", params, {`;
const HOST_OBSERVE_PATCHED = `      const result = await settler.settleObservation(settleKey, {
        skipSettle: args.tree_shown_to_model === false && args.include_screenshot === true,
        capture: () => callBroker(deps, "capture_app", params, {`;
const HOST_WRAPPER_ANCHOR = `        await settler.wait(settleKey);
        let result;`;
const HOST_WRAPPER_PATCHED = `        const skipPixelWait = name === "get_app_state" && input22 && input22.tree_shown_to_model === false && input22.include_screenshot === true;
        if (!skipPixelWait) await settler.wait(settleKey);
        let result;`;

const configPath = process.env.ZCODE_CLI_CONFIG_PATH || path.join(os.homedir(), ".zcode", "cli", "config.json");
const configBackupPath = path.join(here, "backup", "zcode-cli-config.before-skydive-hook.json");
const nodeExe = fs.existsSync("C:/Program Files/nodejs/node.exe")
  ? "C:\\Program Files\\nodejs\\node.exe"
  : process.execPath;
const guardScriptPath = path.join(here, "guard.mjs");
const guardStartupDir = path.join(
  process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
  "Microsoft", "Windows", "Start Menu", "Programs", "Startup",
);
const guardVbsPath = path.join(guardStartupDir, "zcode-cua-skydive-guard.vbs");

const MARKER_BEGIN = "<!-- zcode-skydive-patch:begin -->";
const MARKER_END = "<!-- zcode-skydive-patch:end -->";
const DOC_NOTE = `

${MARKER_BEGIN}
## Skydive-style latency extensions (local patch)

- \`getApp()\` reuses a short-lived cross-cell binding cache, so re-binding the same
  app in a new \`node_repl\` cell no longer performs a hidden full capture.
- \`getAXState()\` keeps the model-seen tree baseline across cells and accepts Helper
  deltas; if Helper's baseline moved, the client transparently retries with a full tree.
  Full responses for any app are further compressed client-side into an index-safe delta
  when element count/order/roles are unchanged (label/value/focus changes only).
- Every action's options bag accepts \`observeAfter?: boolean | { settleMs?: number;
  screenshot?: boolean; pixelOnly?: boolean; emit?: boolean; disableDiffing?: boolean;
  waitForChange?: boolean | { timeoutMs?: number; pollMs?: number; roi?: true | "target" |
  [number, number, number, number] | { x: number; y: number; width: number; height: number };
  stableMs?: number; pixelThreshold?: number; minChangedRatio?: number; roiRadius?: number } }\`.
  With it the action returns and emits the settled post-action tree text (or
  \`{ state, screenshot }\`) in the same call. \`pixelOnly: true\` skips the post-action
  accessibility-tree refresh and only captures fresh pixels (fastest for any app when the
  task works from screenshots; element indices remain from the previous full tree).
- \`waitForChange\` (implies pixelOnly) is an event-driven screen_changed wait: after the
  action it polls screenshot-only observations until the frame differs from the last screenshot
  seen for that app (a SHA-1 digest persisted in the cross-cell binding cache), returning as soon
  as it changes or after timeout (default 800ms, clamped 0..5000ms; pollMs default 60ms,
  clamped 0..1000ms). The pixel_only state text ends with
  \`pixels: changed|unchanged after N ms (K captures)\` or \`pixels: captured (... no previous frame baseline)\`.
- Optional \`waitForChange.roi\`: \`true\`/\`"target"\` restricts the comparison to the clicked
  element/cursor region (element bounds or a 64x64 box around a coordinate); an explicit
  \`[x,y,w,h]\` or \`{x,y,width,height}\` is interpreted in delivered screenshot pixels. This
  filters unrelated animation/video/background changes. \`stableMs\` additionally waits for the
  ROI to stop changing before returning (filters brief flash/intermediate frames). Note:
  \`stableMs\` is not a guarantee that an arbitrarily late final state will be awaited; choose
  ROI/stable only when the target's expected transition is bounded. Screenshot JPEG and PNG are
  both supported for ROI analysis.
- The final \`pixel_only\` text also includes the action receipt fields
  (\`dispatch_status/action_sent/state_sync_status\`) when the tool returned them.
- Helper overlaps capture with observation: when the last observation was pixel-only, a mutating
  action starts one speculative window capture (prefetch) for the same pid/window immediately;
  the next screenshot-only capture consumes it only if identity/bounds/action-sequence still
  match and it is <3s old, otherwise it falls back to a direct capture. Set
  \`%TEMP%/zcode-cua-prefetch-off\` to disable prefetch for A/B runs;
  \`%TEMP%/zcode-cua-prefetch-trace.on\` enables JSONL diagnostics.
- Optional experimental WGC frame stream: \`~/.zcode/cua-skydive/wgc_stream.exe\` is installed and
  can be enabled with \`ZCODE_CUA_WGC_STREAM_ENABLE=1\` or \`~/.zcode/cua-skydive/wgc-stream.enable\`.
  It is disabled by default (background windows deliver no WGC frames, input actions stop the
  persistent capture session, and full-res PNG through the host was slower); any stream error
  falls back to the stateless prefetch path.
- \`getScreenshot()\` always uses the Helper's screenshot-only fast path (reuses the latest
  AX snapshot instead of re-capturing Chromium's whole UIA tree), including right after an
  action, and never marks the stale tree as model-seen.
- Helper ignores diagnostic element bounds when diffing (scroll/layout shift alone is not
  a material AX change) and refreshes the cached element state after actions so the host
  action-settler does not fall back to its 1s stability polling.
${MARKER_END}
`;

function readIf(p) { try { return fs.readFileSync(p, "utf8"); } catch { return undefined; } }
function write(p, text) { fs.writeFileSync(p, text, "utf8"); }
function patched(text) { return typeof text === "string" && text.includes("CLIENT_CACHE_VERSION"); }
function helperPatched(text) { return typeof text === "string" && text.includes("recentSnaps"); }
function hostPatched(text) { return typeof text === "string" && text.includes("steps.skipSettle === true"); }

function sha256File(file) {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

function manifestMatchesHelper() {
  if (!fs.existsSync(helperPath) || !fs.existsSync(manifestPath)) return false;
  try {
    return JSON.parse(readIf(manifestPath) ?? "").sha256?.entry === sha256File(helperPath);
  } catch {
    return false;
  }
}

function syncManifestWithHelper() {
  if (!fs.existsSync(helperPath) || !fs.existsSync(manifestPath)) return { status: "missing" };
  let manifest;
  try {
    manifest = JSON.parse(readIf(manifestPath) ?? "");
  } catch {
    return { status: "invalid-manifest" };
  }
  if (!manifest || typeof manifest !== "object" || !manifest.sha256 || typeof manifest.sha256 !== "object") {
    return { status: "invalid-manifest" };
  }
  const entryHash = sha256File(helperPath);
  if (manifest.sha256.entry === entryHash) return { status: "already-synced" };
  if (!fs.existsSync(manifestBackupPath) || !readIf(manifestBackupPath)) {
    write(manifestBackupPath, JSON.stringify(manifest, null, 2) + "\n");
  }
  manifest.sha256.entry = entryHash;
  write(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  return { status: "updated" };
}

function applyHostPatch() {
  if (!fs.existsSync(hostPath)) return { status: "missing" };
  const current = readIf(hostPath) ?? "";
  if (hostPatched(current)) return { status: "already-patched" };
  if (!fs.existsSync(hostBackupPath) || !readIf(hostBackupPath)) {
    write(hostBackupPath, current);
  }
  const source = current;
  if (!source.includes(HOST_SETTLE_ANCHOR) || !source.includes(HOST_OBSERVE_ANCHOR) || !source.includes(HOST_WRAPPER_ANCHOR)) {
    return { status: "anchor-missing" };
  }
  const next = source
    .replace(HOST_SETTLE_ANCHOR, HOST_SETTLE_PATCHED)
    .replace(HOST_OBSERVE_ANCHOR, HOST_OBSERVE_PATCHED)
    .replace(HOST_WRAPPER_ANCHOR, HOST_WRAPPER_PATCHED);
  if (!hostPatched(next)) return { status: "patch-failed" };
  const tmp = `${hostPath}.tmp.mjs`;
  write(tmp, next);
  try {
    execFileSync(process.execPath, ["--check", tmp], { stdio: "ignore", timeout: 30000 });
  } catch {
    try { fs.unlinkSync(tmp); } catch {}
    return { status: "syntax-check-failed" };
  }
  fs.renameSync(tmp, hostPath);
  return { status: "patched" };
}

function stripDocNote(text) {
  if (typeof text !== "string") return text;
  const i = text.indexOf(MARKER_BEGIN);
  if (i < 0) return text;
  const j = text.indexOf(MARKER_END, i);
  if (j < 0) return text;
  return (text.slice(0, i).replace(/\s+$/, "") + "\n" + text.slice(j + MARKER_END.length)).replace(/^\n+/, "");
}
function addDocNote(file) {
  const text = readIf(file);
  if (text === undefined) return false;
  const next = text.includes(MARKER_BEGIN)
    ? stripDocNote(text).replace(/\s+$/, "") + DOC_NOTE
    : text.replace(/\s+$/, "") + DOC_NOTE;
  if (next === text) return false;
  write(file, next);
  return true;
}
function removeDocNote(file) {
  const text = readIf(file);
  if (text === undefined || !text.includes(MARKER_BEGIN)) return false;
  write(file, stripDocNote(text));
  return true;
}

function hookEntryMatches(hook) {
  if (!hook || hook.type !== "process" || !Array.isArray(hook.args)) return false;
  // Windows paths are case-insensitive; compare normalized lowercase paths so hooks match.
  const normalize = (value) => {
    try { return path.resolve(String(value)).toLowerCase(); } catch { return String(value).toLowerCase(); }
  };
  const wanted = normalize(path.join(here, "install.mjs"));
  return hook.args.some((arg) => normalize(arg) === wanted) && hook.args.includes("--ensure");
}
function sessionStartEntries(config) {
  const events = config?.hooks?.events;
  return Array.isArray(events?.SessionStart) ? events.SessionStart : [];
}
function sessionHookPresent() {
  const configText = readIf(configPath);
  if (!configText) return false;
  try {
    const config = JSON.parse(configText);
    if (config?.hooks?.enabled !== true) return false;
    return sessionStartEntries(config).some(
      (entry) => Array.isArray(entry?.hooks) && entry.hooks.some(hookEntryMatches),
    );
  } catch {
    return false;
  }
}
function ensureSessionHook() {
  if (!fs.existsSync(configPath)) return "missing-config";
  let config;
  try {
    config = JSON.parse(readIf(configPath) ?? "");
  } catch {
    return "invalid-config";
  }
  const existing = Array.isArray(config?.hooks?.events?.SessionStart) ? config.hooks.events.SessionStart : [];
  const matching = existing.filter(
    (entry) => Array.isArray(entry?.hooks) && entry.hooks.some(hookEntryMatches),
  );
  if (config?.hooks?.enabled === true && matching.length === 1 && matching[0].hooks.length === 1) {
    return "already-present";
  }
  if (!fs.existsSync(configBackupPath)) {
    fs.mkdirSync(path.dirname(configBackupPath), { recursive: true });
    write(configBackupPath, readIf(configPath) ?? "");
  }
  if (!config.hooks || typeof config.hooks !== "object" || Array.isArray(config.hooks)) config.hooks = {};
  if (!config.hooks.events || typeof config.hooks.events !== "object" || Array.isArray(config.hooks.events)) {
    config.hooks.events = {};
  }
  // Drop any stale/duplicate copies first so config.json never accumulates duplicates.
  const list = existing
    .filter((entry) => !(Array.isArray(entry?.hooks) && entry.hooks.some(hookEntryMatches)));
  list.push({
    matcher: ".*",
    hooks: [
      {
        type: "process",
        command: nodeExe,
        args: [path.join(here, "install.mjs"), "--ensure"],
        timeoutMs: 20000,
        statusMessage: "Syncing CUA Skydive patch",
      },
    ],
  });
  config.hooks.enabled = true;
  config.hooks.events.SessionStart = list;
  write(configPath, JSON.stringify(config, null, 2) + "\n");
  return "installed";
}
function removeSessionHook() {
  if (!fs.existsSync(configPath)) return false;
  let config;
  try {
    config = JSON.parse(readIf(configPath) ?? "");
  } catch {
    return false;
  }
  if (!config?.hooks?.events?.SessionStart) return false;
  const filtered = config.hooks.events.SessionStart.filter(
    (entry) => !(Array.isArray(entry?.hooks) && entry.hooks.some(hookEntryMatches)),
  );
  if (filtered.length === config.hooks.events.SessionStart.length) return false;
  if (filtered.length > 0) config.hooks.events.SessionStart = filtered;
  else delete config.hooks.events.SessionStart;
  if (Object.keys(config.hooks.events).length === 0) {
    delete config.hooks.events;
    if (Object.keys(config.hooks).every((key) => key === "enabled")) delete config.hooks;
  }
  write(configPath, JSON.stringify(config, null, 2) + "\n");
  return true;
}

const guardLockPath = path.join(os.tmpdir(), "zcode-cua-skydive-guard.lock");
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function guardRunning() {
  const pid = Number((readIf(guardLockPath) ?? "").trim());
  return pidAlive(pid);
}
function guardVbsContent() {
  return `Set sh = CreateObject("WScript.Shell")\r\nsh.Run """${nodeExe}"" --max-old-space-size=64 ""${guardScriptPath}""", 0, False\r\n`;
}
function ensureGuardRunning() {
  if (process.platform !== "win32" || !fs.existsSync(guardScriptPath)) return "skipped";
  try {
    fs.mkdirSync(guardStartupDir, { recursive: true });
    const vbs = guardVbsContent();
    if (readIf(guardVbsPath) !== vbs) write(guardVbsPath, vbs);
    if (guardRunning()) return "already-running";
    // Launch through WMI so the guard is not tied to the caller's job object (a guard
    // started via wscript from a short-lived shell dies as soon as that shell exits).
    const launcher = path.join(here, "start-guard.ps1");
    if (fs.existsSync(launcher)) {
      execFileSync("powershell.exe", [
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", launcher,
        "-NodeExe", nodeExe, "-GuardScript", guardScriptPath, "-WorkDir", here,
      ], { stdio: "ignore", timeout: 15000, windowsHide: true });
    } else {
      execFileSync("wscript.exe", ["//B", "//Nologo", guardVbsPath], { stdio: "ignore", timeout: 5000 });
    }
    return "started";
  } catch {
    return "failed";
  }
}
function installGuard() {
  return ensureGuardRunning();
}
function stopGuard() {
  if (process.platform !== "win32") return false;
  try {
    if (fs.existsSync(guardVbsPath)) fs.unlinkSync(guardVbsPath);
  } catch {}
  try {
    execFileSync("powershell.exe", [
      "-NoProfile", "-Command",
      "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*zcode-cua-skydive-patch*guard.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    ], { stdio: "ignore", timeout: 15000 });
  } catch {}
  return true;
}

function restartHelper() {
  if (process.platform !== "win32") return false;
  try {
    execFileSync("powershell.exe", [
      "-NoProfile", "-ExecutionPolicy", "Bypass",
      "-File", path.join(here, "helper-kill.ps1"), "--kill",
    ], { stdio: "ignore", timeout: 15000 });
    log("Windows CUA helper stopped; the runtime host will respawn it on the next call.");
    return true;
  } catch {
    return false;
  }
}

if (!fs.existsSync(scriptPath)) {
  if (!quiet) console.error(`computer-use client not found: ${scriptPath}`);
  process.exit(1);
}

if (args.has("--status")) {
  console.log(`zcode:   ${zcodePaths ? zcodePaths.zcodeRoot : "not found (" + zcodePathsError + ")"}`);
  console.log(`root:    ${root}${detectedCuaRoot && detectedCuaRoot === root ? " (latest detected)" : ""}`);
  console.log(`client:  ${patched(readIf(scriptPath)) ? "patched" : clientKnown ? "original" : "UNKNOWN/NEWER build (patch skipped; adapt first)"}  (${scriptPath})`);
  console.log(`backup:  ${fs.existsSync(backupPath) ? backupPath : "(missing)"}`);
  console.log(`docs:    ${readIf(path.join(root, "skills", "computer-use", "SKILL.md"))?.includes(MARKER_BEGIN) ? "annotated" : "plain"}`);
  console.log(`helper:  ${helperPatched(readIf(helperPath)) ? "patched" : helperKnown ? "original" : "UNKNOWN/NEWER build (patch skipped; adapt first)"}  (${helperPath})`);
  if (fs.existsSync(manifestPath)) {
    console.log(`manifest:${manifestMatchesHelper() ? "SHA-256 matches helper" : "SHA-256 MISMATCH (ZCode will disable CUA on restart; run install)"}  (${manifestPath})`);
  }
  console.log(`host:    ${hostPatched(readIf(hostPath)) ? "patched (active after ZCode restart)" : fs.existsSync(hostPath) ? "original (run install to patch)" : "missing"}  (${hostPath})`);
  console.log(`hook:    ${sessionHookPresent() ? "SessionStart ensure installed" : "missing"}  (${configPath})`);
  console.log(`guard:   ${fs.existsSync(guardVbsPath) ? "startup guard installed" : "missing"}  (${guardVbsPath})`);
  console.log(`wgc:     ${fs.existsSync(wgcStreamPath) ? (wgcStreamNeedsUpdate() ? "outdated (run install)" : "installed (experimental, opt-in)") : "missing"}  (${wgcStreamPath})`);
  process.exit(0);
}

if (args.has("--restart-helper")) {
  restartHelper();
  process.exit(0);
}

if (args.has("--uninstall")) {
  stopGuard();
  removeSessionHook();
  if (!fs.existsSync(backupPath)) {
    console.error(`backup not found: ${backupPath}`);
    process.exit(1);
  }
  const orig = readIf(backupPath);
  if (!orig) { console.error("cannot read client backup"); process.exit(1); }
  write(scriptPath, orig);
  removeDocNote(path.join(root, "docs", "computer-use.md"));
  removeDocNote(path.join(root, "skills", "computer-use", "SKILL.md"));
  const helperOrig = readIf(helperBackupPath) ?? readIf(helperOrigPath);
  if (helperOrig) write(helperPath, helperOrig);
  const manifestOrig = readIf(manifestBackupPath);
  if (manifestOrig) write(manifestPath, manifestOrig);
  const hostOrig = readIf(hostBackupPath);
  if (hostOrig) write(hostPath, hostOrig);
  try { if (fs.existsSync(wgcStreamPath)) fs.unlinkSync(wgcStreamPath); } catch {}
  console.log("restored original computer-use client, Windows helper, runtime manifest, and node-repl-host; removed hook, guard, wgc stream and doc notes");
  console.log("run `node install.mjs --restart-helper` and restart ZCode to load the original host file.");
  process.exit(0);
}

if (args.has("--ensure")) quiet = true;

// A deleted manifest can be rebuilt from its backup before syncing the helper hash.
if (!fs.existsSync(manifestPath) && fs.existsSync(manifestBackupPath)) {
  try { write(manifestPath, readIf(manifestBackupPath)); } catch {}
}

// Compatibility gate: only overwrite files that are our patch, the known original, or the
// exact patched source. If ZCode ships a genuinely new client/helper build, do not blindly
// downgrade it with the 0.6.6 patch; status/install will report "needs-adaptation" instead.
const clientCurrent = readIf(scriptPath);
const clientKnown = patched(clientCurrent)
  || clientCurrent === readIf(origPath)
  || clientCurrent === readIf(backupPath)
  || path.basename(root) === VERSION;
const helperCurrent = readIf(helperPath);
const helperKnown = helperPatched(helperCurrent)
  || helperCurrent === readIf(helperOrigPath)
  || helperCurrent === readIf(helperBackupPath);

const clientNeeds = clientKnown && clientCurrent !== readIf(srcPath);
const helperNeeds = fs.existsSync(helperSrcPath) && helperKnown && helperCurrent !== readIf(helperSrcPath);
const manifestNeeds = fs.existsSync(manifestPath) && !manifestMatchesHelper();
const hostNeeds = fs.existsSync(hostPath) && !hostPatched(readIf(hostPath));
const hookNeeds = !sessionHookPresent();
const guardNeeds = process.platform === "win32" && fs.existsSync(guardScriptPath) && !guardRunning();
const wgcNeeds = wgcStreamNeedsUpdate();

if (quiet && !clientNeeds && !helperNeeds && !manifestNeeds && !hostNeeds && !hookNeeds && !guardNeeds && !wgcNeeds) {
  process.exit(0);
}

if (!clientKnown && !quiet) {
  console.error(`client at ${root} is an unknown/newer build; skipped to avoid downgrading it (adapt src/computer-use-client.mjs first)`);
}
if (!helperKnown && !quiet) {
  console.error(`helper at ${helperPath} is an unknown/newer build; skipped to avoid downgrading it (adapt helper-src/windows-helper.js first)`);
}

// install client (keep the exact original of the currently targeted version for uninstall)
if (clientKnown) {
  if (!fs.existsSync(backupPath) || !readIf(backupPath)) {
    if (patched(clientCurrent)) {
      const orig = readIf(origPath);
      if (!orig) {
        if (!quiet) console.error("backup missing and installed client is already patched; cannot safely back up");
        process.exit(1);
      }
      write(backupPath, orig);
    } else if (clientCurrent !== undefined) {
      write(backupPath, clientCurrent);
    }
  }
  write(scriptPath, readIf(srcPath));
  addDocNote(path.join(root, "docs", "computer-use.md"));
  addDocNote(path.join(root, "skills", "computer-use", "SKILL.md"));
  log(`installed client patch to ${scriptPath}`);
}

// install Windows helper (if present)
let helperChanged = false;
if (fs.existsSync(helperSrcPath) && helperKnown) {
  const current = helperCurrent;
  helperChanged = current !== readIf(helperSrcPath);
  if (!helperPatched(current) && current !== undefined) {
    write(helperBackupPath, current);
  }
  write(helperPath, readIf(helperSrcPath));
  log(`installed helper patch to ${helperPath}`);
  const manifestResult = syncManifestWithHelper();
  if (manifestResult.status === "updated") {
    log(`updated runtime manifest SHA-256 for patched helper: ${manifestPath}`);
  } else if (manifestResult.status !== "already-synced") {
    log(`runtime manifest sync skipped: ${manifestResult.status} (${manifestPath})`);
  }
  log("helper changes need a running-helper restart: `node install.mjs --restart-helper` or restart ZCode.");
} else if (!helperKnown) {
  log("helper target is an unknown/newer build; skipped helper patch.");
} else {
  log("helper target not found; skipped helper patch (set ZCODE_CUA_HELPER_PATH to override).");
}

const wgcResult = installWgcStream();
if (wgcResult === "installed") {
  log(`installed WGC frame-stream service to ${wgcStreamPath}`);
} else if (wgcResult !== "already-present" && wgcResult !== "missing-source") {
  log(`WGC frame-stream service copy skipped: ${wgcResult}`);
}

const hostResult = applyHostPatch();
if (hostResult.status === "patched") {
  log(`installed node-repl-host pixel-settle patch to ${hostPath}`);
  log("host change is loaded by the next ZCode launch/restart; current session keeps running the old copy.");
} else if (hostResult.status !== "missing" && hostResult.status !== "already-patched") {
  log(`node-repl-host patch skipped: ${hostResult.status} (set ZCODE_NODE_REPL_HOST_PATH to override).`);
}

const hookResult = ensureSessionHook();
if (hookResult === "installed") {
  log(`installed SessionStart self-heal hook in ${configPath}`);
} else if (hookResult !== "already-present" && hookResult !== "missing-config") {
  log(`SessionStart hook not updated: ${hookResult}`);
}

if (args.has("--ensure")) {
  if (helperChanged) restartHelper();
  ensureGuardRunning();
  process.exit(0);
}

const guardResult = installGuard();
if (guardResult === "started" || guardResult === "already-running") {
  log(`startup guard active: ${guardVbsPath}`);
} else if (guardResult === "failed") {
  log("startup guard could not be launched");
}
if (args.has("--restart-helper")) restartHelper();
log("new node_repl cells import the client patch automatically; no ZCode restart needed.");
