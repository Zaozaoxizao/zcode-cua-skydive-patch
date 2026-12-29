// Smoke test for native/wgc-stream: start service, watch a window, fetch frames, measure timing.
// Usage: node test/wgc-stream-smoke.mjs <hwnd> [pid]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const exe = path.join(root, 'native', 'wgc-stream', 'target', 'release', 'wgc_stream.exe');
const hwnd = Number(process.argv[2]);
const pid = Number(process.argv[3] || 0);
if (!hwnd) { console.error('usage: node test/wgc-stream-smoke.mjs <hwnd> [pid]'); process.exit(2); }
const stateFile = path.join(os.tmpdir(), `wgc-stream-state-${process.pid}.json`);
try { fs.rmSync(stateFile); } catch {}

const child = spawn(exe, ['--port', '0', '--state-file', stateFile, '--parent-pid', String(process.pid), '--idle-seconds', '120'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let childOut = '';
child.stdout.on('data', (d) => { childOut += d.toString(); });
child.stderr.on('data', (d) => { childOut += d.toString(); });

async function waitState(timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (st.port) return st;
    } catch {}
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('state file timeout: ' + childOut);
}

async function timed(fn) { const t = Date.now(); const r = await fn(); return { ms: Date.now() - t, r }; }

try {
  const st = await waitState();
  const base = `http://127.0.0.1:${st.port}`;
  const health = await (await fetch(base + '/health')).json();
  console.log('health', JSON.stringify(health));
  const watchRes = await timed(async () => (await fetch(`${base}/watch?hwnd=${hwnd}&pid=${pid}`, { method: 'POST' })).json());
  console.log('watch', watchRes.ms, JSON.stringify(watchRes.r));
  if (!watchRes.r.ok) throw new Error('watch failed');

  async function getFrame(query, saveName) {
    const t0 = Date.now();
    const res = await fetch(base + '/frame?' + query);
    const buf = Buffer.from(await res.arrayBuffer());
    const ms = Date.now() - t0;
    if (!res.ok) return { ms, status: res.status, body: buf.toString().slice(0, 200) };
    if (saveName) fs.writeFileSync(path.join(here, saveName), buf);
    return {
      ms,
      status: res.status,
      bytes: buf.length,
      width: res.headers.get('x-frame-width'),
      height: res.headers.get('x-frame-height'),
      seq: res.headers.get('x-frame-seq'),
      age: res.headers.get('x-frame-age-ms'),
      blank: res.headers.get('x-frame-blank'),
      digest: res.headers.get('x-frame-digest'),
      encodeMs: res.headers.get('x-encode-ms'),
    };
  }

  const full = [];
  for (let i = 0; i < 4; i++) full.push(await getFrame('force_new=1&wait_ms=800&fresh_ms=0&max_edge=0', i === 0 ? 'wgc-stream-full.png' : undefined));
  console.log('full-res force_new', JSON.stringify(full));
  const small = [];
  for (let i = 0; i < 4; i++) small.push(await getFrame('force_new=1&wait_ms=800&fresh_ms=0&max_edge=1280', i === 0 ? 'wgc-stream-1280.png' : undefined));
  console.log('1280 force_new', JSON.stringify(small));
  const after = [];
  for (let i = 0; i < 4; i++) {
    const afterMs = Date.now() + 25;
    after.push(await getFrame(`after_ms=${afterMs}&wait_ms=800&max_edge=1280`));
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log('after_ms+25', JSON.stringify(after));
  const cached = await getFrame('fresh_ms=150&max_edge=1280');
  console.log('cached fresh_ms=150', JSON.stringify(cached));
  const stats = await (await fetch(base + '/stats')).json();
  console.log('stats', JSON.stringify(stats));
  await fetch(base + '/stop', { method: 'POST' });
  const stopped = await (await fetch(base + '/stats')).json();
  console.log('after stop', JSON.stringify(stopped));
} catch (e) {
  console.error('SMOKE ERROR', e?.stack || e, '\nchildOut:', childOut);
  process.exitCode = 1;
} finally {
  try { child.kill(); } catch {}
  await new Promise((r) => setTimeout(r, 150));
  try { fs.rmSync(stateFile); } catch {}
}
