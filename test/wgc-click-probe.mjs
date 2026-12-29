// Does a native PostMessage click stop WGC stream frames? (isolates helper action side effects)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const exe = path.join(root, 'bin', 'wgc_stream.exe');
const hwnd = Number(process.argv[2]);
const pid = Number(process.argv[3]);
const mode = process.argv[4] || 'postmsg';
const stateFile = path.join(os.tmpdir(), `wgc-click-${process.pid}.json`);
try { fs.rmSync(stateFile); } catch {}
const child = spawn(exe, ['--port', '0', '--state-file', stateFile, '--parent-pid', String(process.pid)], { stdio: 'ignore', windowsHide: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let port = 0;
  for (let i = 0; i < 60 && !port; i++) {
    try { port = JSON.parse(fs.readFileSync(stateFile, 'utf8')).port || 0; } catch {}
    if (!port) await sleep(50);
  }
  const base = `http://127.0.0.1:${port}`;
  console.log('watch', JSON.stringify(await (await fetch(`${base}/watch?hwnd=${hwnd}&pid=${pid}`, { method: 'POST' })).json()));
  const stats = async () => await (await fetch(`${base}/stats`)).json();
  await sleep(1200);
  console.log('before', JSON.stringify(await stats()));
  if (mode === 'postmsg') {
    const require = createRequire(import.meta.url);
    const native = require('D:/ZCode/resources/tools/cua-helper/build/Release/ax_native.node');
    const r = await native.postMessageClickAsync(hwnd, pid, 100, 300, 'left', 1);
    console.log('postMessageClickAsync', JSON.stringify(r));
  } else if (mode === 'real') {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, '_realclick.ps1'), '100', '300'], { encoding: 'utf8' });
    console.log('real click', out.trim());
  }
  await sleep(600);
  console.log('after click', JSON.stringify(await stats()));
  await sleep(1200);
  console.log('later', JSON.stringify(await stats()));
  await fetch(`${base}/stop`, { method: 'POST' });
} catch (e) {
  console.error('ERR', e?.stack || e);
} finally {
  try { child.kill(); } catch {}
  try { fs.rmSync(stateFile); } catch {}
}
