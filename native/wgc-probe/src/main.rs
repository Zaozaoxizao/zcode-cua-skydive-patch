// Native Windows Graphics Capture (WGC) frame-pool probe.
// Measures setup/latency/CPU/memory/blank-frame behavior for a single window.
// Usage:
//   wgc_probe.exe --hwnd <hwnd> [--seconds 5] [--throttle-ms 100]
//                 [--copy-every-frame] [--no-copy] [--png out.png]
use std::collections::VecDeque;
use std::fs::File;
use std::io::BufWriter;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use windows::core::{HSTRING, IInspectable, Interface};
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::{IDirect3DDevice, IDirect3DSurface};
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D, D3D11_CPU_ACCESS_READ,
    D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE, D3D11_MAP_READ, D3D11_SDK_VERSION,
    D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Foundation::HMODULE;
use windows::Win32::System::ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS};
use windows::Win32::System::Threading::{GetCurrentProcess, GetProcessTimes};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::RoGetActivationFactory;

#[derive(Default)]
struct Args {
    hwnd: isize,
    seconds: f64,
    throttle_ms: f64,
    min_interval_ms: f64,
    copy_every_frame: bool,
    no_copy: bool,
    png: Option<String>,
}

fn parse_args() -> Result<Args, String> {
    let mut a = Args {
        hwnd: 0,
        seconds: 5.0,
        throttle_ms: 100.0,
        min_interval_ms: 0.0,
        copy_every_frame: false,
        no_copy: false,
        png: None,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        match arg.as_str() {
            "--hwnd" => a.hwnd = it.next().ok_or("--hwnd needs value")?.parse().map_err(|_| "bad hwnd")?,
            "--seconds" => a.seconds = it.next().ok_or("--seconds needs value")?.parse().map_err(|_| "bad seconds")?,
            "--throttle-ms" => a.throttle_ms = it.next().ok_or("--throttle-ms needs value")?.parse().map_err(|_| "bad throttle")?,
            "--min-interval-ms" => a.min_interval_ms = it.next().ok_or("--min-interval-ms needs value")?.parse().map_err(|_| "bad min interval")?,
            "--copy-every-frame" => a.copy_every_frame = true,
            "--no-copy" => a.no_copy = true,
            "--png" => a.png = Some(it.next().ok_or("--png needs value")?),
            other => return Err(format!("unknown arg: {other}")),
        }
    }
    if a.hwnd == 0 {
        return Err("--hwnd is required".into());
    }
    Ok(a)
}

fn cpu_times_ms() -> (f64, f64) {
    unsafe {
        let mut creation = Default::default();
        let mut exit = Default::default();
        let mut kernel = Default::default();
        let mut user = Default::default();
        let ok = GetProcessTimes(GetCurrentProcess(), &mut creation, &mut exit, &mut kernel, &mut user);
        if ok.is_ok() {
            let k = ((kernel.dwHighDateTime as u64) << 32 | kernel.dwLowDateTime as u64) as f64 / 10000.0;
            let u = ((user.dwHighDateTime as u64) << 32 | user.dwLowDateTime as u64) as f64 / 10000.0;
            (k, u)
        } else {
            (0.0, 0.0)
        }
    }
}

fn memory_mb() -> (f64, f64) {
    unsafe {
        let mut pmc = PROCESS_MEMORY_COUNTERS {
            cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
            ..Default::default()
        };
        if GetProcessMemoryInfo(GetCurrentProcess(), &mut pmc, pmc.cb).is_ok() {
            (pmc.WorkingSetSize as f64 / 1048576.0, pmc.PeakWorkingSetSize as f64 / 1048576.0)
        } else {
            (0.0, 0.0)
        }
    }
}

fn fnv1a(data: &[u8]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    for &b in data {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

struct State {
    device: Option<ID3D11Device>,
    context: Option<ID3D11DeviceContext>,
    staging: Option<ID3D11Texture2D>,
    width: u32,
    height: u32,
    throttle_ms: f64,
    copy_every_frame: bool,
    no_copy: bool,
    started: Instant,
    first_frame_ms: Option<f64>,
    last_arrival: Option<Instant>,
    frames_arrived: u64,
    copies: u64,
    size_changes: u64,
    copy_ms: VecDeque<f64>,
    intervals_ms: VecDeque<f64>,
    blank_frames: u64,
    changed_frames: u64,
    last_digest: Option<u64>,
    last_copy_at: Option<Instant>,
    last_size: (u32, u32),
    last_luma: f64,
    nonblack_ratio: f64,
    last_rgba: Option<Vec<u8>>,
    errors: u64,
    last_error: Option<String>,
}

impl State {
    fn new(throttle_ms: f64, copy_every_frame: bool, no_copy: bool) -> Self {
        Self {
            device: None,
            context: None,
            staging: None,
            width: 0,
            height: 0,
            throttle_ms,
            copy_every_frame,
            no_copy,
            started: Instant::now(),
            first_frame_ms: None,
            last_arrival: None,
            frames_arrived: 0,
            copies: 0,
            size_changes: 0,
            copy_ms: VecDeque::with_capacity(4096),
            intervals_ms: VecDeque::with_capacity(4096),
            blank_frames: 0,
            changed_frames: 0,
            last_digest: None,
            last_copy_at: None,
            last_size: (0, 0),
            last_luma: 0.0,
            nonblack_ratio: 0.0,
            last_rgba: None,
            errors: 0,
            last_error: None,
        }
    }
}

unsafe fn surface_texture(surface: &IDirect3DSurface) -> windows::core::Result<ID3D11Texture2D> {
    let access: IDirect3DDxgiInterfaceAccess = surface.cast()?;
    access.GetInterface::<ID3D11Texture2D>()
}

fn ensure_staging(state: &mut State, texture: &ID3D11Texture2D, _width: u32, _height: u32) -> bool {
    let device = match &state.device {
        Some(d) => d,
        None => return false,
    };
    let mut desc = D3D11_TEXTURE2D_DESC::default();
    unsafe { texture.GetDesc(&mut desc) };
    if state.staging.is_some() && state.width == desc.Width && state.height == desc.Height && state.last_size == (desc.Width, desc.Height) {
        return true;
    }
    let mut sd = D3D11_TEXTURE2D_DESC::default();
    sd.Width = desc.Width;
    sd.Height = desc.Height;
    sd.MipLevels = 1;
    sd.ArraySize = 1;
    sd.Format = desc.Format;
    sd.SampleDesc.Count = 1;
    sd.SampleDesc.Quality = 0;
    sd.Usage = D3D11_USAGE_STAGING;
    sd.BindFlags = 0;
    sd.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
    sd.MiscFlags = 0;
    let mut tex: Option<ID3D11Texture2D> = None;
    let hr = unsafe { device.CreateTexture2D(&sd, None, Some(&mut tex)) };
    match hr {
        Ok(()) => {
            state.staging = tex;
            state.width = desc.Width;
            state.height = desc.Height;
            state.last_size = (desc.Width, desc.Height);
            true
        }
        Err(_) => {
            state.width = 0;
            state.height = 0;
            false
        }
    }
}

fn copy_frame_to_rgba(state: &mut State, texture: &ID3D11Texture2D) -> windows::core::Result<(Vec<u8>, f64, f64, u64)> {
    let w = state.width;
    let h = state.height;
    let ctx = state.context.as_ref().ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_FAIL))?;
    let staging = state.staging.as_ref().ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_FAIL))?;
    unsafe {
        ctx.CopyResource(staging, texture);
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        ctx.Map(staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?;
        let row_pitch = mapped.RowPitch as usize;
        let src = std::slice::from_raw_parts(mapped.pData as *const u8, row_pitch * h as usize);
        let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
        for y in 0..h as usize {
            let srow = &src[y * row_pitch..y * row_pitch + (w as usize) * 4];
            let drow = &mut rgba[y * w as usize * 4..(y + 1) * w as usize * 4];
            // BGRA -> RGBA
            for x in 0..w as usize {
                drow[x * 4] = srow[x * 4 + 2];
                drow[x * 4 + 1] = srow[x * 4 + 1];
                drow[x * 4 + 2] = srow[x * 4];
                drow[x * 4 + 3] = srow[x * 4 + 3];
            }
        }
        ctx.Unmap(staging, 0);
        // sample luma / non-black stats (stride 16 pixels for speed)
        let mut sum = 0u64;
        let mut nonblack = 0u64;
        let mut samples = 0u64;
        let mut maxv = 0u8;
        for y in (0..h as usize).step_by(8) {
            for x in (0..w as usize).step_by(8) {
                let p = (y * w as usize + x) * 4;
                let r = rgba[p] as u32;
                let g = rgba[p + 1] as u32;
                let b = rgba[p + 2] as u32;
                let l = (r * 299 + g * 587 + b * 114) / 1000;
                sum += l as u64;
                if r > 4 || g > 4 || b > 4 {
                    nonblack += 1;
                }
                maxv = maxv.max(r.max(g).max(b) as u8);
                samples += 1;
            }
        }
        let luma = if samples > 0 { sum as f64 / samples as f64 } else { 0.0 };
        let ratio = if samples > 0 { nonblack as f64 / samples as f64 } else { 0.0 };
        let _ = maxv;
        let digest = fnv1a(&rgba);
        Ok((rgba, luma, ratio, digest))
    }
}

fn save_png(path: &str, rgba: &[u8], w: u32, h: u32) -> Result<(), String> {
    let file = File::create(path).map_err(|e| e.to_string())?;
    let mut encoder = png::Encoder::new(BufWriter::new(file), w, h);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let mut writer = encoder.write_header().map_err(|e| e.to_string())?;
    writer.write_image_data(rgba).map_err(|e| e.to_string())?;
    Ok(())
}

fn main() {
    let args = match parse_args() {
        Ok(a) => a,
        Err(e) => {
            eprintln!("args error: {e}");
            std::process::exit(2);
        }
    };
    let t_setup = Instant::now();
    let result = std::panic::catch_unwind(|| run(args));
    match result {
        Ok(Ok(json)) => {
            println!("{json}");
        }
        Ok(Err(e)) => {
            eprintln!("probe error: {e}");
            std::process::exit(1);
        }
        Err(_) => {
            eprintln!("probe panicked");
            std::process::exit(1);
        }
    }
    let _ = t_setup;
}

fn run(args: Args) -> Result<String, String> {
    let t_setup = Instant::now();
    unsafe {
        let supported = GraphicsCaptureSession::IsSupported().unwrap_or(false);
        if !supported {
            return Err("GraphicsCaptureSession::IsSupported() == false".into());
        }
        let mut device_opt: Option<ID3D11Device> = None;
        let mut context_opt: Option<ID3D11DeviceContext> = None;
        let mut feature = Default::default();
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE(std::ptr::null_mut()),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device_opt),
            Some(&mut feature),
            Some(&mut context_opt),
        )
        .map_err(|e| format!("D3D11CreateDevice: {e}"))?;
        let device = device_opt.ok_or("no D3D11 device")?;
        let context = context_opt.ok_or("no D3D11 context")?;

        let dxgi_device: IDXGIDevice = device.cast().map_err(|e| format!("cast IDXGIDevice: {e}"))?;
        let inspectable = CreateDirect3D11DeviceFromDXGIDevice(&dxgi_device).map_err(|e| format!("CreateDirect3D11DeviceFromDXGIDevice: {e}"))?;
        let winrt_device: IDirect3DDevice = inspectable.cast().map_err(|e| format!("cast IDirect3DDevice: {e}"))?;

        let interop: IGraphicsCaptureItemInterop = RoGetActivationFactory(&HSTRING::from("Windows.Graphics.Capture.GraphicsCaptureItem"))
            .map_err(|e| format!("RoGetActivationFactory: {e}"))?;
        let hwnd = windows::Win32::Foundation::HWND(args.hwnd as *mut std::ffi::c_void);
        let item: GraphicsCaptureItem = interop.CreateForWindow(hwnd).map_err(|e| format!("CreateForWindow: {e}"))?;
        let size = item.Size().map_err(|e| format!("item.Size: {e}"))?;
        if size.Width <= 0 || size.Height <= 0 {
            return Err("window has empty size".into());
        }
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            3,
            size,
        )
        .map_err(|e| format!("CreateFreeThreaded: {e}"))?;
        let session = pool.CreateCaptureSession(&item).map_err(|e| format!("CreateCaptureSession: {e}"))?;
        let cursor_ok = session.SetIsCursorCaptureEnabled(false).is_ok();
        let border_set = session.SetIsBorderRequired(false);
        let border_ok = border_set.is_ok();
        let border_err = border_set.err().map(|e| e.to_string());
        let min_interval_res = session.SetMinUpdateInterval(windows::Foundation::TimeSpan {
            Duration: (args.min_interval_ms.max(0.0) * 10000.0) as i64,
        });
        let min_interval_set = min_interval_res.is_ok();
        let min_interval_err = min_interval_res.err().map(|e| e.to_string());

        let state = Arc::new(Mutex::new(State::new(args.throttle_ms, args.copy_every_frame, args.no_copy)));
        {
            let mut s = state.lock().unwrap();
            s.device = Some(device.clone());
            s.context = Some(context.clone());
        }

        let st_handler = state.clone();
        let handler = windows::Foundation::TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |sender, _args| {
            // sender is Ref<Option<Direct3D11CaptureFramePool>>
            let pool_ref: &Direct3D11CaptureFramePool = match sender.as_ref() {
                Some(p) => p,
                None => return Ok(()),
            };
            let frame = match pool_ref.TryGetNextFrame() {
                Ok(f) => f,
                Err(_) => return Ok(()),
            };
            let now = Instant::now();
            let mut s = match st_handler.lock() {
                Ok(g) => g,
                Err(p) => p.into_inner(),
            };
            s.frames_arrived += 1;
            if s.first_frame_ms.is_none() {
                s.first_frame_ms = Some(now.duration_since(s.started).as_secs_f64() * 1000.0);
            }
            if let Some(last) = s.last_arrival {
                let iv = now.duration_since(last).as_secs_f64() * 1000.0;
                if s.intervals_ms.len() >= 4096 { s.intervals_ms.pop_front(); }
                s.intervals_ms.push_back(iv);
            }
            s.last_arrival = Some(now);

            let size = match frame.ContentSize() {
                Ok(sz) => sz,
                Err(_) => {
                    let _ = frame.Close();
                    return Ok(());
                }
            };
            let new_w = size.Width as u32;
            let new_h = size.Height as u32;
            let resized = s.last_size != (0, 0) && s.last_size != (new_w, new_h);
            if s.last_size != (new_w, new_h) {
                if s.last_size != (0, 0) { s.size_changes += 1; }
                s.last_size = (new_w, new_h);
            }
            let should_copy = if s.no_copy {
                false
            } else if s.copy_every_frame || resized || s.staging.is_none() {
                true
            } else {
                match s.last_copy_at {
                    None => true,
                    Some(t) => now.duration_since(t).as_secs_f64() * 1000.0 >= s.throttle_ms,
                }
            };
            if should_copy {
                let t0 = Instant::now();
                let tex_result: windows::core::Result<ID3D11Texture2D> = (|| {
                    let surface = frame.Surface()?;
                    surface_texture(&surface)
                })();
                match tex_result {
                    Ok(texture) => {
                        if ensure_staging(&mut s, &texture, size.Width as u32, size.Height as u32) {
                            match copy_frame_to_rgba(&mut s, &texture) {
                                Ok((rgba, luma, ratio, digest)) => {
                                    let ms = t0.elapsed().as_secs_f64() * 1000.0;
                                    s.copies += 1;
                                    if s.copy_ms.len() >= 4096 { s.copy_ms.pop_front(); }
                                    s.copy_ms.push_back(ms);
                                    s.last_copy_at = Some(now);
                                    if let Some(prev) = s.last_digest {
                                        if prev != digest { s.changed_frames += 1; }
                                    }
                                    s.last_digest = Some(digest);
                                    if luma < 1.0 || ratio < 0.001 { s.blank_frames += 1; }
                                    s.last_luma = luma;
                                    s.nonblack_ratio = ratio;
                                    s.last_rgba = Some(rgba);
                                }
                                Err(e) => {
                                    s.errors += 1;
                                    s.last_error = Some(format!("copy_frame: {e}"));
                                }
                            }
                        }
                    }
                    Err(e) => {
                        s.errors += 1;
                        s.last_error = Some(format!("surface_texture: {e}"));
                    }
                }
            }
            let _ = frame.Close();
            Ok(())
        });

        let token = pool.FrameArrived(&handler).map_err(|e| format!("FrameArrived: {e}"))?;
        session.StartCapture().map_err(|e| format!("StartCapture: {e}"))?;
        let setup_ms = t_setup.elapsed().as_secs_f64() * 1000.0;
        let (cpu_k0, cpu_u0) = cpu_times_ms();
        let (mem0, _peak0) = memory_mb();
        let dur = Duration::from_secs_f64(args.seconds.max(0.05));
        std::thread::sleep(dur);
        let (cpu_k1, cpu_u1) = cpu_times_ms();
        let (mem1, peak1) = memory_mb();

        let _ = session.Close();
        let _ = pool.RemoveFrameArrived(token);
        let _ = pool.Close();
        drop(handler);

        let s = state.lock().unwrap();
        if let Some(path) = &args.png {
            if let Some(rgba) = &s.last_rgba {
                if s.width > 0 && s.height > 0 {
                    let _ = save_png(path, rgba, s.width, s.height);
                }
            }
        }
        let mut copy_ms: Vec<f64> = s.copy_ms.iter().copied().collect();
        copy_ms.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let p95 = if copy_ms.is_empty() { 0.0 } else { copy_ms[(copy_ms.len() * 95 / 100).min(copy_ms.len() - 1)] };
        let copy_avg = if copy_ms.is_empty() { 0.0 } else { copy_ms.iter().sum::<f64>() / copy_ms.len() as f64 };
        let mut intervals: Vec<f64> = s.intervals_ms.iter().copied().collect();
        intervals.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let iv_med = if intervals.is_empty() { 0.0 } else { intervals[intervals.len() / 2] };
        let iv_p95 = if intervals.is_empty() { 0.0 } else { intervals[(intervals.len() * 95 / 100).min(intervals.len() - 1)] };
        let wall_s = args.seconds.max(0.05);
        let cpu_ms = (cpu_k1 + cpu_u1) - (cpu_k0 + cpu_u0);
        let json = serde_json::json!({
            "hwnd": args.hwnd,
            "supported": supported,
            "size": [size.Width, size.Height],
            "setup_ms": round2(setup_ms),
            "seconds": wall_s,
            "cursor_capture_disabled": cursor_ok,
            "border_required_false_ok": border_ok,
            "border_error": border_err,
            "min_update_interval_set_ok": min_interval_set,
            "min_update_interval_ms": args.min_interval_ms,
            "min_update_interval_error": min_interval_err,
            "frames_arrived": s.frames_arrived,
            "arrived_fps": round2(s.frames_arrived as f64 / wall_s),
            "copies": s.copies,
            "copy_fps": round2(s.copies as f64 / wall_s),
            "first_frame_ms": s.first_frame_ms.map(round2),
            "copy_ms_avg": round2(copy_avg),
            "copy_ms_p95": round2(p95),
            "copy_ms_max": round2(*copy_ms.last().unwrap_or(&0.0)),
            "interval_ms_median": round2(iv_med),
            "interval_ms_p95": round2(iv_p95),
            "changed_frames": s.changed_frames,
            "blank_frames": s.blank_frames,
            "luma": round2(s.last_luma),
            "nonblack_ratio": round3(s.nonblack_ratio),
            "size_changes": s.size_changes,
            "errors": s.errors,
            "last_error": s.last_error,
            "cpu_ms_during": round2(cpu_ms),
            "cpu_percent_1core": round2(cpu_ms / (wall_s * 1000.0) * 100.0),
            "working_set_mb": round2(mem1),
            "peak_working_set_mb": round2(peak1),
            "working_set_start_mb": round2(mem0),
            "threads_hint": "callback on WGC free-threaded pool thread",
        });
        Ok(json.to_string())
    }
}

fn round2(v: f64) -> f64 { (v * 100.0).round() / 100.0 }
fn round3(v: f64) -> f64 { (v * 1000.0).round() / 1000.0 }
