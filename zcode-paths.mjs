// Resolve ZCode installation paths so the patch can be installed on any machine.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveZcodePaths({ zcodeRoot, env = process.env } = {}) {
  const home = env.USERPROFILE || env.HOME || os.homedir();
  const candidates = [];
  if (zcodeRoot) candidates.push(zcodeRoot);
  if (env.ZCODE_ROOT) candidates.push(env.ZCODE_ROOT);
  candidates.push(
    "D:/ZCode",
    "C:/Program Files/ZCode",
    "C:/Program Files (x86)/ZCode",
    path.join(home, "AppData", "Local", "Programs", "ZCode"),
    path.join(home, "AppData", "Local", "ZCode"),
    path.join(home, "ZCode"),
    path.join(home, "Desktop", "ZCode"),
  );
  let root;
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      const resources = path.join(candidate, "resources");
      if (fs.existsSync(path.join(resources, "app.asar")) || fs.existsSync(path.join(resources, "tools", "cua-helper", "dist", "windows-helper.js"))) {
        root = path.resolve(candidate);
        break;
      }
    } catch {}
  }
  if (!root) {
    throw new Error("ZCode installation not found. Pass --zcode-root <dir> or set ZCODE_ROOT (must contain resources/app.asar).");
  }
  const resourcesDir = path.join(root, "resources");
  return {
    zcodeRoot: root,
    resourcesDir,
    asarPath: path.join(resourcesDir, "app.asar"),
    helperPath: path.join(resourcesDir, "tools", "cua-helper", "dist", "windows-helper.js"),
    manifestPath: path.join(resourcesDir, "tools", "cua-helper", "runtime-manifest.json"),
    helperDir: path.join(resourcesDir, "tools", "cua-helper"),
    home,
  };
}
