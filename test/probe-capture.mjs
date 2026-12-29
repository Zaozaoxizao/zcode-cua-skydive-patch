// Direct native-addon capture probe (system Node). Measures WGC capture latency for a Windows pid.
// Usage: node test/probe-capture.mjs <pid> [windowTitleSubstr]
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const native = require('D:/ZCode/resources/tools/cua-helper/build/Release/ax_native.node');
const pid = Number(process.argv[2]);
const titleFilter = process.argv[3] || '';
const now = () => Number(process.hrtime.bigint()) / 1e6;

const wins = (native.listWindows(pid) || []).filter((w) => !titleFilter || String(w.title || '').includes(titleFilter));
console.log('windows', JSON.stringify(wins.map((w) => ({ id: w.window_id, title: w.title, bounds: w.bounds, minimized: w.minimized, onscreen: w.onscreen, bundle: w.bundle_id }))));
const win = wins.find((w) => !w.minimized) || wins[0];
if (!win) { console.error('no window'); process.exit(1); }

let t = now();
const tree = native.captureApp(pid, win.window_id);
console.log('captureApp ms', (now() - t).toFixed(1), 'bundle', tree?.app?.bundle_id, 'bounds', JSON.stringify(tree?.window?.bounds), 'elements', tree?.elements?.length);
if (!tree) process.exit(1);
const bundle = tree.app.bundle_id;

const times = [];
let png;
for (let i = 0; i < 12; i++) {
  t = now();
  const out = await native.captureWindowPngVerifiedAsync(win.window_id, pid, bundle, tree.window.bounds);
  const ms = now() - t;
  png = out?.data ?? out;
  times.push(+ms.toFixed(1));
}
console.log('captureWindowPngVerifiedAsync ms', JSON.stringify(times));
if (png) {
  const buf = Buffer.from(png);
  console.log('png bytes', buf.length, 'sig', buf.slice(1, 4).toString(), 'dims', buf.readUInt32BE(16), 'x', buf.readUInt32BE(20));
}

// monitor capture timing (primary display)
try {
  const displays = native.displays();
  const primary = displays.find((d) => d.main) || displays[0];
  console.log('primary bounds', JSON.stringify(primary?.bounds));
  const mt = [];
  for (let i = 0; i < 6; i++) {
    t = now();
    const out = await native.captureMonitorPngAsync(primary.bounds);
    mt.push(+(now() - t).toFixed(1));
    if (!png && out?.data) png = out.data;
  }
  console.log('captureMonitorPngAsync ms', JSON.stringify(mt));
} catch (e) {
  console.log('monitor err', e?.message || e);
}
