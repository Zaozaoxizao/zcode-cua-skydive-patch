// Watch a window with wgc_stream and log /stats every 500ms to observe frame delivery lifetime.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const exe = path.join(path.dirname(here), 'bin', 'wgc_stream.exe');
const hwnd = Number(process.argv[2]);
const pid = Number(process.argv[3] || 0);
const secs = Number(process.argv[4] || 6);
const stateFile = path.join(os.tmpdir(), `wgc-lifetime-${process.pid}.json`);
try { fs.rmSync(stateFile); } catch {}
const child = spawn(exe, ['--port', '0', '--state-file', stateFile, '--parent-pid', String(process.pid)], { stdio: 'ignore', windowsHide: true });
try {
  let port = 0;
  for (let i = 0; i < 60 && !port; i++) {
    try { port = JSON.parse(fs.readFileSync(stateFile, 'utf8')).port || 0; } catch {}
    if (!port) await new Promise((r) => setTimeout(r, 50));
  }
  if (!port) throw new Error('no port');
  const base = `http://127.0.0.1:${port}`;
  const w = await (await fetch(`${base}/watch?hwnd=${hwnd}&pid=${pid}`, { method: 'POST' })).json();
  console.log('watch', JSON.stringify(w));
  const t0 = Date.now();
  for (let i = 0; i < Math.ceil((secs * 1000) / 500); i++) {
    await new Promise((r) => setTimeout(r, 500));
    const s = await (await fetch(`${base}/stats`)).json();
    console.log(`t=${Date.now() - t0}ms arrived=${s.frames_arrived} copies=${s.copies} latest_age=${s.latest_age_ms} watching=${s.watching_hwnd}`);
  }
  await fetch(`${base}/stop`, { method: 'POST' });
} catch (e) {
  console.error('ERR', e?.stack || e);
} finally {
  try { child.kill(); } catch {}
  try { fs.rmSync(stateFile); } catch {}
}
