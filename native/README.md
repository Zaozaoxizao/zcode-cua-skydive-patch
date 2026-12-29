# Native WGC frame-stream module (experimental)

`wgc-stream` is a standalone Windows Graphics Capture (WGC) frame service used by the
optional WGC frame-stream path in the helper. It is **disabled by default** because
measurements on the development machine showed it cannot reliably beat the default
action-prefetch path; see the root README "WGC 帧流实验" section.

## Layout

- `native/wgc-stream/` — HTTP frame service (`wgc_stream.exe`):
  - `POST /watch?hwnd=<hwnd>&pid=<pid>` starts/switches a persistent WGC capture session.
  - `GET /frame?after_ms=<unix_ms>&fresh_ms=<ms>&wait_ms=<ms>&max_edge=<px>&force_new=1`
    returns a PNG of the latest/next frame (headers include width/height/seq/age/blank/encode_ms).
  - `POST /stop`, `GET /stats`, `GET /health`.
  - Captures only on demand: the FrameArrived callback only grabs a frame when a request
    waits; CPU is spent on demand-copy (about 15–18ms wall per copy), not per-frame encoding.
- `native/wgc-probe/` — measurement CLI (`wgc_probe.exe --hwnd ... --seconds 5 --throttle-ms 100`),
  prints JSON with frame rate, copy/encode latency, blank frames, CPU/memory.

## Build (Windows, Rust 1.100+, cargo offline cache or network)

```powershell
cd native/wgc-stream
cargo build --release --offline
copy target\release\wgc_stream.exe ..\..\bin\wgc_stream.exe

cd ..\wgc-probe
cargo build --release --offline
```

The prebuilt `bin/wgc_stream.exe` in this repository is produced by the command above
(x86_64 Windows, depends only on system DLLs: d3d11, combase, winrt, kernel32...).
`install.mjs` copies it to `~/.zcode/cua-skydive/wgc_stream.exe`.

## Enable the experimental stream path

```powershell
$env:ZCODE_CUA_WGC_STREAM_ENABLE = "1"   # or create ~/.zcode/cua-skydive/wgc-stream.enable
```

Diagnostics (same trace file as the prefetch path):

```powershell
# create %TEMP%/zcode-cua-prefetch-trace.on to enable JSONL trace
node test/wgc-stream-smoke.mjs <hwnd> <pid>   # raw service test
node test/wgc-lifetime.mjs <hwnd> <pid> 5    # frame delivery lifetime
node test/probe-capture.mjs <pid>            # stateless native capture baseline
```

## Measured summary (this machine, Edge 1920×1020, 144Hz display)

| Metric | Result |
| --- | --- |
| Static/background window WGC frame delivery | 0–4 fps (no frames on demand) |
| Foreground animated window WGC delivery | 140–144 fps callbacks |
| Callback CPU (no copies) | ~0.3–0.8% of one core |
| Copy at 10 fps throttle (static) | ~1.25% of one core; copy wall 15–18ms |
| Copy at 10 fps throttle (animated) | ~1.56% of one core |
| Full-res PNG encode (on demand) | ~23–34ms; 1280 downscale ~60–102ms |
| Raw service `/frame` latency (animated, full PNG) | 46–74ms (force new), 105–124ms (after_ms+25 at 1280) |
| Working set | 35MB idle, 50–57MB after copies |

Integration findings that led to opt-in default:
- Windows allows one active WGC capture session per window: the stateless fallback capture
  fails while the stream session holds the window, so the helper stops the stream before
  falling back.
- Background/occluded windows (Chromium occlusion throttling) deliver no/sparse frames;
  the service fast-fails (`409 no_frames`) and the helper falls back to stateless capture.
- In tests, input actions (PostMessage/foreground clicks) caused the persistent capture's
  `FrameArrived` callbacks to stop while a fresh capture session still received frames;
  this makes action→next-frame streaming unreliable without a native session-recovery path.
- Full-resolution PNG (1.4MB) through the host's sharp decode/resize/JPEG pipeline made
  `getScreenshot` slower (~1.2s) than the stateless path (~0.4s), so a future version would
  need native JPEG output at the host's 1280px agent size.
