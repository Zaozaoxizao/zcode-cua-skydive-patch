// Probe capture timing by region size + CPU cost.
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const native = require('D:/ZCode/resources/tools/cua-helper/build/Release/ax_native.node');
const now = () => Number(process.hrtime.bigint()) / 1e6;

const displays = native.displays();
const primary = displays.find((d) => d.main) || displays[0];
console.log('display', JSON.stringify(primary.bounds));
for (const [w, h] of [[1920, 1080], [960, 540], [480, 270], [240, 135], [120, 68], [64, 64], [16, 16]]) {
  const bounds = [0, 0, w, h];
  const times = [];
  let info = '';
  for (let i = 0; i < 8; i++) {
    const t = now();
    const out = await native.captureMonitorPngAsync(bounds);
    times.push(+(now() - t).toFixed(1));
    const data = out?.data ?? out;
    let buf = null;
    if (typeof data === 'string' || Buffer.isBuffer(data) || data instanceof Uint8Array) buf = Buffer.from(data);
    if (i === 0) info = `outKeys=${out && typeof out === 'object' ? Object.keys(out).join(',') : typeof out} dataType=${typeof data} dataKeys=${data && typeof data === 'object' && !(data instanceof Uint8Array) ? Object.keys(data).join(',') : ''}`;
    if (i === 0 && buf && buf.length > 24) info += ` bytes=${buf.length} dims=${buf.readUInt32BE(16)}x${buf.readUInt32BE(20)}`;
  }
  console.log(`${w}x${h}`, JSON.stringify(times), info);
}

// CPU cost: 30 full window frames for Edge pid from argv
const pid = Number(process.argv[2] || 0);
if (pid) {
  const wins = native.listWindows(pid) || [];
  const win = wins.find((w) => !w.minimized);
  if (win) {
    const tree = native.captureApp(pid, win.window_id);
    const bundle = tree.app.bundle_id;
    const bounds = tree.window.bounds;
    // warm
    await native.captureWindowPngVerifiedAsync(win.window_id, pid, bundle, bounds);
    const c0 = process.cpuUsage();
    const t0 = now();
    for (let i = 0; i < 30; i++) await native.captureWindowPngVerifiedAsync(win.window_id, pid, bundle, bounds);
    const wall = now() - t0;
    const cpu = process.cpuUsage(c0);
    console.log('30 window frames wallMs', wall.toFixed(0), 'avg', (wall / 30).toFixed(1), 'cpuUserMs', (cpu.user / 1000).toFixed(1), 'cpuSysMs', (cpu.system / 1000).toFixed(1), 'cpuPerFrameMs', ((cpu.user + cpu.system) / 1000 / 30).toFixed(1));

    const c1 = process.cpuUsage();
    const t1 = now();
    for (let i = 0; i < 30; i++) await native.captureMonitorPngAsync([0, 0, 240, 135]);
    const wall1 = now() - t1;
    const cpu1 = process.cpuUsage(c1);
    console.log('30 small-region frames wallMs', wall1.toFixed(0), 'avg', (wall1 / 30).toFixed(1), 'cpuPerFrameMs', ((cpu1.user + cpu1.system) / 1000 / 30).toFixed(1));
  }
}
