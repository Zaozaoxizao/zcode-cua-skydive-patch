// wgc_stream.exe — on-demand Windows Graphics Capture frame service for ZCode CUA.
//
// Protocol (HTTP on 127.0.0.1, ephemeral port written to --state-file):
//   GET  /health
//   POST /watch?hwnd=<hwnd>&pid=<pid>   start/switch capture for a window
//   POST /stop                          stop capture
//   GET  /frame?after_ms=<unix_ms>&fresh_ms=<ms>&wait_ms=<ms>&max_edge=<px>&force_new=1
//        -> PNG bytes (headers: X-Frame-Width, X-Frame-Height, X-Frame-Seq,
//           X-Frame-Age-Ms, X-Frame-Blank, X-Frame-Digest, X-Encode-Ms)
//   GET  /stats
//
// Design: the WGC frame pool runs continuously (Windows delivers frames at display refresh),
// but frames are only copied to CPU/encoded when a /frame request is waiting or a fresh
// cached frame is requested. Callback work is TryGetNextFrame + Close (~<1% of one core).
use std::collections::HashMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use windows::core::{HSTRING, IInspectable, Interface};
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::{IDirect3DDevice, IDirect3DSurface};
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{CloseHandle, HWND};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::RoGetActivationFactory;
use windows::Win32::UI::WindowsAndMessaging::{GetWindowThreadProcessId, IsWindow};

fn now_unix_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn fnv1a(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

#[derive(Clone)]
struct FrameBuf {
    rgba: Vec<u8>,
    width: u32,
    height: u32,
    seq: u64,
    arrival_ms: i64,
    digest: u64,
    luma: f64,
    nonblack_ratio: f64,
    blank: bool,
}

struct Inner {
    device: Option<ID3D11Device>,
    context: Option<ID3D11DeviceContext>,
    staging: Option<ID3D11Texture2D>,
    staging_w: u32,
    staging_h: u32,
    seq: u64,
    arrival_ms: i64,
    callbacks: u64,
    try_errors: u64,
    frames_arrived: u64,
    copies: u64,
    copy_wall_ms_sum: f64,
    copy_wall_ms_max: f64,
    encode_ms_sum: f64,
    encode_ms_max: f64,
    digest_changed: u64,
    last_digest: Option<u64>,
    latest: Option<FrameBuf>,
    need_capture_at: Option<i64>,
    active_hwnd: Option<isize>,
    generation: u64,
    last_error: Option<String>,
    errors: u64,
    watch_count: u64,
}

impl Inner {
    fn new() -> Self {
        Self {
            device: None,
            context: None,
            staging: None,
            staging_w: 0,
            staging_h: 0,
            seq: 0,
            arrival_ms: 0,
            frames_arrived: 0,
            copies: 0,
            copy_wall_ms_sum: 0.0,
            copy_wall_ms_max: 0.0,
            encode_ms_sum: 0.0,
            encode_ms_max: 0.0,
            digest_changed: 0,
            last_digest: None,
            latest: None,
            need_capture_at: None,
            active_hwnd: None,
            generation: 0,
            last_error: None,
            errors: 0,
            watch_count: 0,
            callbacks: 0,
            try_errors: 0,
        }
    }
}

struct Manager {
    state: Mutex<Inner>,
    cv: Condvar,
    frame_lock: Mutex<()>,
    watch_lock: Mutex<()>,
    capture: Mutex<Option<CaptureHandle>>,
    last_request: AtomicI64,
    stopping: AtomicBool,
}

struct SendHandler(windows::Foundation::TypedEventHandler<Direct3D11CaptureFramePool, IInspectable>);
unsafe impl Send for SendHandler {}
unsafe impl Sync for SendHandler {}

struct CaptureHandle {
    hwnd: isize,
    generation: u64,
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    token: i64,
    _item: GraphicsCaptureItem,
    // Keep the delegate alive for the whole capture lifetime: dropping the local
    // TypedEventHandler after spawn_capture returns stops frames from being delivered.
    _handler: SendHandler,
    width: u32,
    height: u32,
    border_ok: bool,
    border_err: Option<String>,
    cursor_disabled: bool,
    setup_ms: f64,
}

enum FrameError {
    NotWatching,
    NoFrames,
    Timeout,
    Internal(String),
}

fn surface_texture(surface: &IDirect3DSurface) -> windows::core::Result<ID3D11Texture2D> {
    let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
    unsafe { access.GetInterface::<ID3D11Texture2D>() }
}

fn ensure_staging(inner: &mut Inner, desc_w: u32, desc_h: u32, format: windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT) -> bool {
    if inner.staging.is_some() && inner.staging_w == desc_w && inner.staging_h == desc_h {
        return true;
    }
    let device = match &inner.device {
        Some(d) => d.clone(),
        None => return false,
    };
    let mut sd = D3D11_TEXTURE2D_DESC::default();
    sd.Width = desc_w;
    sd.Height = desc_h;
    sd.MipLevels = 1;
    sd.ArraySize = 1;
    sd.Format = format;
    sd.SampleDesc.Count = 1;
    sd.SampleDesc.Quality = 0;
    sd.Usage = D3D11_USAGE_STAGING;
    sd.BindFlags = 0;
    sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    sd.MiscFlags = 0;
    let mut tex: Option<ID3D11Texture2D> = None;
    let res = unsafe { device.CreateTexture2D(&sd, None, Some(&mut tex)) };
    match res {
        Ok(()) => {
            inner.staging = tex;
            inner.staging_w = desc_w;
            inner.staging_h = desc_h;
            true
        }
        Err(e) => {
            inner.last_error = Some(format!("CreateTexture2D: {e}"));
            inner.errors += 1;
            false
        }
    }
}

fn capture_frame_rgba(inner: &mut Inner, frame: &windows::Graphics::Capture::Direct3D11CaptureFrame) -> Result<(Vec<u8>, u32, u32, f64, f64, u64), String> {
    let surface = frame.Surface().map_err(|e| format!("Surface: {e}"))?;
    let texture = surface_texture(&surface).map_err(|e| format!("surface_texture: {e}"))?;
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { texture.GetDesc(&mut desc) };
    let w = desc.Width;
    let h = desc.Height;
    if w == 0 || h == 0 || w > 16384 || h > 16384 {
        return Err(format!("bad texture size {w}x{h}"));
    }
    if !ensure_staging(inner, w, h, desc.Format) {
        return Err("staging texture unavailable".into());
    }
    let ctx = inner.context.as_ref().ok_or("no context")?;
    let staging = inner.staging.as_ref().ok_or("no staging")?;
    unsafe {
        ctx.CopyResource(staging, &texture);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        ctx.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped)).map_err(|e| format!("Map: {e}"))?;
        let row_pitch = mapped.RowPitch as usize;
        let src = std::slice::from_raw_parts(mapped.pData as *const u8, row_pitch * h as usize);
        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h as usize {
            let srow = &src[y * row_pitch..y * row_pitch + (w as usize) * 4];
            let drow = &mut rgba[y * w as usize * 4..(y + 1) * w as usize * 4];
            for x in 0..w as usize {
                drow[x * 4] = srow[x * 4 + 2];
                drow[x * 4 + 1] = srow[x * 4 + 1];
                drow[x * 4 + 2] = srow[x * 4];
                drow[x * 4 + 3] = srow[x * 4 + 3];
            }
        }
        ctx.Unmap(staging, 0);
        let mut sum = 0u64;
        let mut nonblack = 0u64;
        let mut samples = 0u64;
        for y in (0..h as usize).step_by(8) {
            for x in (0..w as usize).step_by(8) {
                let p = (y * w as usize + x) * 4;
                let r = rgba[p] as u32;
                let g = rgba[p + 1] as u32;
                let b = rgba[p + 2] as u32;
                sum += ((r * 299 + g * 587 + b * 114) / 1000) as u64;
                if r > 4 || g > 4 || b > 4 {
                    nonblack += 1;
                }
                samples += 1;
            }
        }
        let luma = if samples > 0 { sum as f64 / samples as f64 } else { 0.0 };
        let ratio = if samples > 0 { nonblack as f64 / samples as f64 } else { 0.0 };
        let digest = fnv1a(&rgba);
        Ok((rgba, w, h, luma, ratio, digest))
    }
}

fn spawn_capture(mgr: &Arc<Manager>, hwnd_value: isize, expected_pid: Option<u32>) -> Result<serde_json::Value, String> {
    unsafe {
        let hwnd = HWND(hwnd_value as *mut std::ffi::c_void);
        if !IsWindow(Some(hwnd)).as_bool() {
            return Err(format!("hwnd {hwnd_value} is not a valid window"));
        }
        let mut actual_pid: u32 = 0;
        GetWindowThreadProcessId(hwnd, Some(&mut actual_pid));
        if let Some(pid) = expected_pid {
            if pid != 0 && actual_pid != pid {
                return Err(format!("hwnd {hwnd_value} belongs to pid {actual_pid}, expected {pid}"));
            }
        }
        let supported = GraphicsCaptureSession::IsSupported().unwrap_or(false);
        if !supported {
            return Err("GraphicsCaptureSession::IsSupported() == false".into());
        }
        let t_setup = Instant::now();
        let (device, context, winrt_device) = {
            let mut state = mgr.state.lock().unwrap();
            if state.device.is_none() {
                let mut device_opt: Option<ID3D11Device> = None;
                let mut context_opt: Option<ID3D11DeviceContext> = None;
                let mut feature = Default::default();
                D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    windows::Win32::Foundation::HMODULE(std::ptr::null_mut()),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    None,
                    D3D11_SDK_VERSION,
                    Some(&mut device_opt),
                    Some(&mut feature),
                    Some(&mut context_opt),
                )
                .map_err(|e| format!("D3D11CreateDevice: {e}"))?;
                let dev = device_opt.ok_or("no D3D11 device")?;
                let ctx = context_opt.ok_or("no D3D11 context")?;
                let dxgi: IDXGIDevice = dev.cast().map_err(|e| format!("cast IDXGIDevice: {e}"))?;
                let insp = CreateDirect3D11DeviceFromDXGIDevice(&dxgi).map_err(|e| format!("CreateDirect3D11DeviceFromDXGIDevice: {e}"))?;
                let winrt_dev: IDirect3DDevice = insp.cast().map_err(|e| format!("cast IDirect3DDevice: {e}"))?;
                state.device = Some(dev.clone());
                state.context = Some(ctx.clone());
                (dev, ctx, winrt_dev)
            } else {
                let dev = state.device.clone().unwrap();
                let ctx = state.context.clone().unwrap();
                let dxgi: IDXGIDevice = dev.cast().map_err(|e| format!("cast IDXGIDevice: {e}"))?;
                let insp = CreateDirect3D11DeviceFromDXGIDevice(&dxgi).map_err(|e| format!("CreateDirect3D11DeviceFromDXGIDevice: {e}"))?;
                let winrt_dev: IDirect3DDevice = insp.cast().map_err(|e| format!("cast IDirect3DDevice: {e}"))?;
                let _ = ctx;
                (dev, state.context.clone().unwrap(), winrt_dev)
            }
        };
        let _ = (&device, &context);
        let interop: IGraphicsCaptureItemInterop = RoGetActivationFactory(&HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureItem"))
            .map_err(|e| format!("RoGetActivationFactory: {e}"))?;
        let item: GraphicsCaptureItem = interop.CreateForWindow(hwnd).map_err(|e| format!("CreateForWindow: {e}"))?;
        let size = item.Size().map_err(|e| format!("item.Size: {e}"))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err("window has empty size".into());
        }
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&winrt_device, DirectXPixelFormat::B8G8R8A8UIntNormalized, 3, size)
            .map_err(|e| format!("CreateFreeThreaded: {e}"))?;
        let session = pool.CreateCaptureSession(&item).map_err(|e| format!("CreateCaptureSession: {e}"))?;
        let cursor_disabled = session.SetIsCursorCaptureEnabled(false).is_ok();
        let border_res = session.SetIsBorderRequired(false);
        let border_ok = border_res.is_ok();
        let border_err = border_res.err().map(|e| e.to_string());

        let generation = {
            let mut state = mgr.state.lock().unwrap();
            state.generation += 1;
            state.watch_count += 1;
            let gen = state.generation;
            state.active_hwnd = Some(hwnd_value);
            state.latest = None;
            state.need_capture_at = None;
            state.staging = None;
            state.staging_w = 0;
            state.staging_h = 0;
            state.seq = 0;
            state.arrival_ms = 0;
            state.last_digest = None;
            gen
        };

        let mgr_cb = mgr.clone();
        let handler = windows::Foundation::TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |sender, _args| {
            let pool_ref: &Direct3D11CaptureFramePool = match sender.as_ref() {
                Some(p) => p,
                None => return Ok(()),
            };
            let now = now_unix_ms();
            let mut s = match mgr_cb.state.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            if s.generation != generation || s.active_hwnd != Some(hwnd_value) {
                return Ok(());
            }
            s.callbacks += 1;
            let frame = match pool_ref.TryGetNextFrame() {
                Ok(f) => f,
                Err(_) => {
                    s.try_errors += 1;
                    return Ok(());
                }
            };
            s.seq += 1;
            s.frames_arrived += 1;
            s.arrival_ms = now;
            let should_capture = match s.need_capture_at {
                Some(thr) => now >= thr,
                None => false,
            };
            if should_capture {
                let t0 = Instant::now();
                match capture_frame_rgba(&mut s, &frame) {
                    Ok((rgba, w, h, luma, ratio, digest)) => {
                        let copy_ms = t0.elapsed().as_secs_f64() * 1000.0;
                        s.copies += 1;
                        s.copy_wall_ms_sum += copy_ms;
                        if copy_ms > s.copy_wall_ms_max { s.copy_wall_ms_max = copy_ms; }
                        if let Some(prev) = s.last_digest {
                            if prev != digest { s.digest_changed += 1; }
                        }
                        s.last_digest = Some(digest);
                        let blank = luma < 1.0 || ratio < 0.001;
                        s.latest = Some(FrameBuf {
                            rgba,
                            width: w,
                            height: h,
                            seq: s.seq,
                            arrival_ms: now,
                            digest,
                            luma,
                            nonblack_ratio: ratio,
                            blank,
                        });
                        s.need_capture_at = None;
                        mgr_cb.cv.notify_all();
                    }
                    Err(e) => {
                        s.errors += 1;
                        s.last_error = Some(e);
                        s.need_capture_at = None;
                        mgr_cb.cv.notify_all();
                    }
                }
            }
            let _ = frame.Close();
            Ok(())
        });

        let token = pool.FrameArrived(&handler).map_err(|e| format!("FrameArrived: {e}"))?;
        session.StartCapture().map_err(|e| format!("StartCapture: {e}"))?;
        let setup_ms = t_setup.elapsed().as_secs_f64() * 1000.0;

        {
            let mut cap = mgr.capture.lock().unwrap();
            *cap = Some(CaptureHandle {
                hwnd: hwnd_value,
                generation,
                pool,
                session,
                token,
                _item: item,
                _handler: SendHandler(handler),
                width: size.Width as u32,
                height: size.Height as u32,
                border_ok,
                border_err: border_err.clone(),
                cursor_disabled,
                setup_ms,
            });
        }
        // Wait for one frame to validate the stream and catch black/protected frames early.
        let first = get_frame(mgr, 0, 0, 900, true);
        let (first_ok, blank, luma, first_ms, first_err) = match first {
            Ok(fb) => (true, fb.blank, fb.luma, setup_ms, None),
            Err(e) => {
                let msg = match e {
                    FrameError::Timeout => "timeout waiting for first frame".to_string(),
                    FrameError::NotWatching => "not watching".to_string(),
                    FrameError::NoFrames => "no frames".to_string(),
                    FrameError::Internal(s) => s,
                };
                (false, false, 0.0, setup_ms, Some(msg))
            }
        };
        Ok(serde_json::json!({
            "ok": true,
            "hwnd": hwnd_value,
            "pid": actual_pid,
            "width": size.Width,
            "height": size.Height,
            "setup_ms": (setup_ms * 100.0).round() / 100.0,
            "border_required_false_ok": border_ok,
            "border_error": border_err,
            "cursor_capture_disabled": cursor_disabled,
            "first_frame": {
                "ok": first_ok,
                "blank": blank,
                "luma": (luma * 100.0).round() / 100.0,
                "elapsed_ms": (first_ms * 100.0).round() / 100.0,
                "error": first_err
            }
        }))
    }
}

fn stop_capture(mgr: &Arc<Manager>) {
    let handle = {
        let mut cap = mgr.capture.lock().unwrap();
        cap.take()
    };
    {
        let mut state = mgr.state.lock().unwrap();
        state.generation += 1;
        state.active_hwnd = None;
        state.latest = None;
        state.need_capture_at = None;
        state.staging = None;
        state.staging_w = 0;
        state.staging_h = 0;
    }
    if let Some(h) = handle {
        unsafe {
            let _ = h.session.Close();
            let _ = h.pool.RemoveFrameArrived(h.token);
            let _ = h.pool.Close();
        }
        drop(h);
    }
    mgr.cv.notify_all();
}

fn get_frame(mgr: &Arc<Manager>, after_ms: i64, fresh_ms: i64, wait_ms: u64, force_new: bool) -> Result<FrameBuf, FrameError> {
    let _guard = mgr.frame_lock.lock().unwrap();
    let request_started_ms = now_unix_ms();
    let effective_after = if after_ms > 0 { after_ms } else if force_new { request_started_ms } else { 0 };
    let deadline = Instant::now() + Duration::from_millis(wait_ms.min(5000));
    let mut inner = match mgr.state.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    loop {
        if inner.active_hwnd.is_none() {
            return Err(FrameError::NotWatching);
        }
        let now = now_unix_ms();
        let candidate = if let Some(f) = &inner.latest {
            let usable = if effective_after > 0 {
                f.arrival_ms >= effective_after
            } else if fresh_ms <= 0 {
                true
            } else {
                now - f.arrival_ms <= fresh_ms
            };
            if usable { Some(f.clone()) } else { None }
        } else {
            None
        };
        if let Some(f) = candidate {
            return Ok(f);
        }
        // If the window is static/occluded (WGC delivers no frames), fail fast so the
        // helper falls back to the stateless capture path instead of waiting out a timeout.
        let flow_age = if inner.arrival_ms > 0 { now - inner.arrival_ms } else { i64::MAX };
        // Before the first callback, allow waiting for the initial frame (up to wait_ms).
        // Once callbacks have existed, fail fast if the stream has gone quiet for >150ms.
        if inner.callbacks > 0 && flow_age > 150 {
            inner.need_capture_at = None;
            return Err(FrameError::NoFrames);
        }
        inner.need_capture_at = Some(if effective_after > 0 { effective_after } else { now });
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            inner.need_capture_at = None;
            return Err(FrameError::Timeout);
        }
        let (g, wait_res) = match mgr.cv.wait_timeout(inner, remaining) {
            Ok(v) => v,
            Err(p) => p.into_inner(),
        };
        inner = g;
        if wait_res.timed_out() {
            // One last chance: a frame may have arrived right at the timeout edge.
            let now2 = now_unix_ms();
            if let Some(f) = &inner.latest {
                let usable = if effective_after > 0 { f.arrival_ms >= effective_after } else if fresh_ms <= 0 { true } else { now2 - f.arrival_ms <= fresh_ms };
                if usable {
                    return Ok(f.clone());
                }
            }
            inner.need_capture_at = None;
            return Err(FrameError::Timeout);
        }
    }
}

// PNG encoding (downscaled to host's agent max edge when requested).
// Encoding happens on the request thread, never on the WGC callback thread.
fn encode_png_scaled(rgba: &[u8], w: u32, h: u32, max_edge: u32) -> Result<Vec<u8>, FrameError> {
    let (out, ow, oh) = if max_edge > 0 && w.max(h) > max_edge {
        let scale = max_edge as f64 / w.max(h) as f64;
        let nw = (((w as f64) * scale).round() as u32).max(1);
        let nh = (((h as f64) * scale).round() as u32).max(1);
        (downscale_bilinear(rgba, w, h, nw, nh), nw, nh)
    } else {
        (rgba.to_vec(), w, h)
    };
    let mut out_bytes: Vec<u8> = Vec::new();
    {
        let mut encoder = png::Encoder::new(&mut out_bytes, ow, oh);
        encoder.set_color(png::ColorType::Rgba);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header().map_err(|e| FrameError::Internal(format!("png header: {e}")))?;
        writer.write_image_data(&out).map_err(|e| FrameError::Internal(format!("png data: {e}")))?;
    }
    Ok(out_bytes)
}

fn downscale_bilinear(src: &[u8], sw: u32, sh: u32, dw: u32, dh: u32) -> Vec<u8> {
    let mut out = vec![0u8; (dw as usize) * (dh as usize) * 4];
    let sx_ratio = sw as f64 / dw as f64;
    let sy_ratio = sh as f64 / dh as f64;
    for y in 0..dh {
        let fy = (y as f64 + 0.5) * sy_ratio - 0.5;
        let y0 = fy.floor() as i32;
        let y1 = (y0 + 1).min(sh as i32 - 1).max(0);
        let y0c = y0.clamp(0, sh as i32 - 1);
        let wy = fy - y0 as f64;
        for x in 0..dw {
            let fx = (x as f64 + 0.5) * sx_ratio - 0.5;
            let x0 = fx.floor() as i32;
            let x1 = (x0 + 1).min(sw as i32 - 1).max(0);
            let x0c = x0.clamp(0, sw as i32 - 1);
            let wx = fx - x0 as f64;
            let p00 = ((y0c as usize) * (sw as usize) + x0c as usize) * 4;
            let p10 = ((y0c as usize) * (sw as usize) + x1 as usize) * 4;
            let p01 = ((y1 as usize) * (sw as usize) + x0c as usize) * 4;
            let p11 = ((y1 as usize) * (sw as usize) + x1 as usize) * 4;
            let o = ((y as usize) * (dw as usize) + x as usize) * 4;
            for c in 0..4 {
                let top = src[p00 + c] as f64 * (1.0 - wx) + src[p10 + c] as f64 * wx;
                let bot = src[p01 + c] as f64 * (1.0 - wx) + src[p11 + c] as f64 * wx;
                out[o + c] = (top * (1.0 - wy) + bot * wy).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

fn parse_query(query: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let mut it = pair.splitn(2, '=');
        let k = it.next().unwrap_or("");
        let v = it.next().unwrap_or("");
        map.insert(url_decode(k), url_decode(v));
    }
    map
}

fn url_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                let hi = (bytes[i + 1] as char).to_digit(16);
                let lo = (bytes[i + 2] as char).to_digit(16);
                if let (Some(h), Some(l)) = (hi, lo) {
                    out.push((h * 16 + l) as u8);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn parse_i64(map: &HashMap<String, String>, key: &str, default: i64) -> i64 {
    map.get(key).and_then(|v| v.parse::<i64>().ok()).unwrap_or(default)
}

fn respond_json(stream: &mut TcpStream, status: u16, reason: &str, value: &serde_json::Value) {
    let body = value.to_string();
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body.as_bytes());
}

fn respond_png(stream: &mut TcpStream, fb: &FrameBuf, png: &[u8], encode_ms: f64, png_w: u32, png_h: u32) {
    let age = (now_unix_ms() - fb.arrival_ms).max(0);
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\
X-Frame-Width: {}\r\nX-Frame-Height: {}\r\nX-Png-Width: {}\r\nX-Png-Height: {}\r\nX-Frame-Seq: {}\r\nX-Frame-Age-Ms: {}\r\nX-Frame-Blank: {}\r\n\
X-Frame-Digest: {:016x}\r\nX-Frame-Luma: {:.2}\r\nX-Encode-Ms: {:.2}\r\n\r\n",
        png.len(),
        fb.width,
        fb.height,
        png_w,
        png_h,
        fb.seq,
        age,
        if fb.blank { 1 } else { 0 },
        fb.digest,
        fb.luma,
        encode_ms
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(png);
}

fn handle_client(mgr: Arc<Manager>, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_millis(2000)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(15000)));
    mgr.last_request.store(now_unix_ms(), Ordering::Relaxed);
    let mut buf = [0u8; 8192];
    let mut data: Vec<u8> = Vec::new();
    loop {
        match stream.read(&mut buf) {
            Ok(0) => return,
            Ok(n) => {
                data.extend_from_slice(&buf[..n]);
                if data.windows(4).any(|w| w == b"\r\n\r\n") || data.len() > 16384 {
                    break;
                }
            }
            Err(_) => return,
        }
    }
    let text = String::from_utf8_lossy(&data);
    let mut lines = text.split("\r\n");
    let req_line = match lines.next() {
        Some(l) => l,
        None => return,
    };
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("/");
    let (path, query) = match target.split_once('?') {
        Some((p, q)) => (p, q),
        None => (target, ""),
    };
    let q = parse_query(query);
    match (method, path) {
        ("GET", "/health") => {
            let inner = mgr.state.lock().unwrap();
            respond_json(&mut stream, 200, "OK", &serde_json::json!({
                "ok": true,
                "pid": std::process::id(),
                "watching_hwnd": inner.active_hwnd,
                "frames_arrived": inner.frames_arrived,
                "callbacks": inner.callbacks,
                "try_errors": inner.try_errors,
                "copies": inner.copies,
            }));
        }
        ("POST", "/watch") | ("GET", "/watch") => {
            let _g = mgr.watch_lock.lock().unwrap();
            let hwnd = parse_i64(&q, "hwnd", 0);
            let pid = parse_i64(&q, "pid", 0);
            if hwnd == 0 {
                respond_json(&mut stream, 400, "Bad Request", &serde_json::json!({"ok": false, "error": "missing hwnd"}));
                return;
            }
            let already = {
                let cap = mgr.capture.lock().unwrap();
                match &*cap {
                    Some(h) if h.hwnd == hwnd as isize => true,
                    _ => false,
                }
            };
            if already {
                let cap = mgr.capture.lock().unwrap();
                let h = cap.as_ref().unwrap();
                respond_json(&mut stream, 200, "OK", &serde_json::json!({
                    "ok": true,
                    "hwnd": h.hwnd,
                    "width": h.width,
                    "height": h.height,
                    "setup_ms": (h.setup_ms * 100.0).round() / 100.0,
                    "border_required_false_ok": h.border_ok,
                    "border_error": h.border_err,
                    "cursor_capture_disabled": h.cursor_disabled,
                    "reused": true,
                }));
                return;
            }
            stop_capture(&mgr);
            let result = spawn_capture(&mgr, hwnd as isize, if pid > 0 { Some(pid as u32) } else { None });
            match result {
                Ok(v) => respond_json(&mut stream, 200, "OK", &v),
                Err(e) => {
                    stop_capture(&mgr);
                    respond_json(&mut stream, 500, "Internal Server Error", &serde_json::json!({"ok": false, "error": e}));
                }
            }
        }
        ("POST", "/stop") | ("GET", "/stop") => {
            let _g = mgr.watch_lock.lock().unwrap();
            stop_capture(&mgr);
            respond_json(&mut stream, 200, "OK", &serde_json::json!({"ok": true, "stopped": true}));
        }
        ("GET", "/frame") => {
            let after_ms = parse_i64(&q, "after_ms", 0);
            let fresh_ms = parse_i64(&q, "fresh_ms", 200);
            let wait_ms = parse_i64(&q, "wait_ms", 500).clamp(0, 5000) as u64;
            let max_edge = parse_i64(&q, "max_edge", 0).clamp(0, 8192) as u32;
            let force_new = parse_i64(&q, "force_new", 0) != 0;
            match get_frame(&mgr, after_ms, fresh_ms, wait_ms, force_new) {
                Ok(fb) => {
                    let t_enc = Instant::now();
                    let (pw, ph) = if max_edge > 0 && fb.width.max(fb.height) > max_edge {
                        let scale = max_edge as f64 / fb.width.max(fb.height) as f64;
                        ((((fb.width as f64) * scale).round() as u32).max(1), (((fb.height as f64) * scale).round() as u32).max(1))
                    } else {
                        (fb.width, fb.height)
                    };
                    match encode_png_scaled(&fb.rgba, fb.width, fb.height, max_edge) {
                        Ok(png) => {
                            let enc_ms = t_enc.elapsed().as_secs_f64() * 1000.0;
                            {
                                let mut s = mgr.state.lock().unwrap();
                                s.encode_ms_sum += enc_ms;
                                if enc_ms > s.encode_ms_max { s.encode_ms_max = enc_ms; }
                            }
                            respond_png(&mut stream, &fb, &png, enc_ms, pw, ph);
                        }
                        Err(e) => {
                            let msg = match e { FrameError::Internal(s) => s, FrameError::NoFrames => "no_frames".into(), _ => "encode error".into() };
                            respond_json(&mut stream, 500, "Internal Server Error", &serde_json::json!({"ok": false, "error": msg}));
                        }
                    }
                }
                Err(FrameError::NotWatching) => {
                    respond_json(&mut stream, 409, "Conflict", &serde_json::json!({"ok": false, "error": "not_watching"}));
                }
                Err(FrameError::NoFrames) => {
                    respond_json(&mut stream, 409, "Conflict", &serde_json::json!({"ok": false, "error": "no_frames"}));
                }
                Err(FrameError::Timeout) => {
                    respond_json(&mut stream, 504, "Gateway Timeout", &serde_json::json!({"ok": false, "error": "timeout"}));
                }
                Err(FrameError::Internal(e)) => {
                    respond_json(&mut stream, 500, "Internal Server Error", &serde_json::json!({"ok": false, "error": e}));
                }
            }
        }
        ("GET", "/stats") => {
            let s = mgr.state.lock().unwrap();
            respond_json(&mut stream, 200, "OK", &serde_json::json!({
                "ok": true,
                "watching_hwnd": s.active_hwnd,
                "width": s.staging_w,
                "height": s.staging_h,
                "frames_arrived": s.frames_arrived,
                "callbacks": s.callbacks,
                "try_errors": s.try_errors,
                "copies": s.copies,
                "copy_wall_ms_avg": if s.copies > 0 { (s.copy_wall_ms_sum / s.copies as f64 * 100.0).round() / 100.0 } else { 0.0 },
                "copy_wall_ms_max": (s.copy_wall_ms_max * 100.0).round() / 100.0,
                "encode_ms_avg": if s.copies > 0 { (s.encode_ms_sum / s.copies as f64 * 100.0).round() / 100.0 } else { 0.0 },
                "encode_ms_max": (s.encode_ms_max * 100.0).round() / 100.0,
                "digest_changed": s.digest_changed,
                "errors": s.errors,
                "last_error": s.last_error,
                "watch_count": s.watch_count,
                "latest_age_ms": if s.latest.is_some() { (now_unix_ms() - s.arrival_ms).max(0) } else { -1 },
            }));
        }
        _ => {
            respond_json(&mut stream, 404, "Not Found", &serde_json::json!({"ok": false, "error": "not_found"}));
        }
    }
}

fn process_alive(pid: u32) -> bool {
    unsafe {
        match OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            Ok(h) => {
                let mut code: u32 = 0;
                let ok = GetExitCodeProcess(h, &mut code).is_ok();
                let _ = CloseHandle(h);
                ok && code == 259
            }
            Err(_) => false,
        }
    }
}

fn main() {
    let mut port: u16 = 0;
    let mut state_file: Option<String> = None;
    let mut parent_pid: u32 = 0;
    let mut idle_secs: i64 = 180;
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--port" => port = it.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            "--state-file" => state_file = it.next(),
            "--parent-pid" => parent_pid = it.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            "--idle-seconds" => idle_secs = it.next().and_then(|v| v.parse().ok()).unwrap_or(180),
            other => {
                eprintln!("unknown arg: {other}");
                std::process::exit(2);
            }
        }
    }
    let mgr = Arc::new(Manager {
        state: Mutex::new(Inner::new()),
        cv: Condvar::new(),
        frame_lock: Mutex::new(()),
        watch_lock: Mutex::new(()),
        capture: Mutex::new(None),
        last_request: AtomicI64::new(now_unix_ms()),
        stopping: AtomicBool::new(false),
    });
    let listener = match TcpListener::bind(("127.0.0.1", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("bind failed: {e}");
            std::process::exit(1);
        }
    };
    let actual_port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    if let Some(path) = &state_file {
        let tmp = format!("{path}.tmp");
        let body = serde_json::json!({"port": actual_port, "pid": std::process::id()}).to_string();
        let _ = fs::write(&tmp, &body);
        let _ = fs::rename(&tmp, path);
    }
    println!("{{\"ok\":true,\"port\":{actual_port},\"pid\":{}}}", std::process::id());
    let _ = std::io::stdout().flush();

    // Parent/idle watchdog.
    {
        let mgr = mgr.clone();
        let sf = state_file.clone();
        thread::spawn(move || loop {
            thread::sleep(Duration::from_millis(1000));
            let parent_gone = parent_pid != 0 && !process_alive(parent_pid);
            let idle = idle_secs > 0 && now_unix_ms() - mgr.last_request.load(Ordering::Relaxed) > idle_secs * 1000;
            if parent_gone || idle {
                mgr.stopping.store(true, Ordering::Relaxed);
                stop_capture(&mgr);
                if let Some(p) = &sf {
                    let _ = fs::remove_file(p);
                }
                std::process::exit(0);
            }
        });
    }

    for conn in listener.incoming() {
        match conn {
            Ok(stream) => {
                let mgr = mgr.clone();
                thread::spawn(move || handle_client(mgr, stream));
            }
            Err(_) => {
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}
