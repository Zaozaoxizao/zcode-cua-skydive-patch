// Mock-bridge tests for the action→observation pipeline extensions:
//   - client waitForChange (OpenSkydive-style screen_changed wait, hash-gated, cross-cell baseline)
//   - emitted result happens once (not once per poll capture)
// Run: node test/pipeline.test.mjs
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import zlib from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const clientPath = process.env.CUA_CLIENT_PATH
  ? path.resolve(process.env.CUA_CLIENT_PATH)
  : path.join(
      os.homedir(),
      ".zcode/cli/plugins/cache/zcode-plugins-official/computer-use/0.6.6/scripts/computer-use-client.mjs",
    );
const cachePath = path.join(os.tmpdir(), `zcode-cua-client-${process.pid}.json`);

// Minimal PNG fixture writer (RGBA, 8-bit, filter 0) for ROI pixel-diff tests.
const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const t = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function makePng(width, height, rects = []) {
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 8;
    rgba[i + 1] = 8;
    rgba[i + 2] = 8;
    rgba[i + 3] = 255;
  }
  for (const rect of rects) {
    const color = rect.color ?? [255, 255, 255, 255];
    for (let y = Math.max(0, rect.y); y < Math.min(height, rect.y + rect.h); y += 1) {
      for (let x = Math.max(0, rect.x); x < Math.min(width, rect.x + rect.w); x += 1) {
        const i = (y * width + x) * 4;
        rgba[i] = color[0];
        rgba[i + 1] = color[1];
        rgba[i + 2] = color[2];
        rgba[i + 3] = color[3];
      }
    }
  }
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

let importSeq = 0;
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

function makeMock() {
  const calls = [];
  const emittedText = [];
  const emittedStructured = [];
  const queue = [];
  let stateCounter = 10;
  const bridge = {
    documentationRoot: root,
    assertAvailable() {},
    async call(method, args) {
      calls.push({ method, args: JSON.parse(JSON.stringify(args)) });
      if (method === "left_click") {
        return {
          content: [{ type: "text", text: '{"action_sent":true,"dispatch_status":"accepted"}' }],
          structuredContent: { action_sent: true, dispatch_status: "accepted" },
        };
      }
      if (method === "get_app_state") {
        const next = queue.length > 0 ? queue.shift() : null;
        const frame = next ?? "frame-default";
        const frameData = Buffer.isBuffer(frame) || frame instanceof Uint8Array ? Buffer.from(frame) : Buffer.from(String(frame));
        const id = `s-${stateCounter++}`;
        return {
          content: [
            { type: "text", text: `tree ${id}` },
            { type: "image", data: frameData.toString("base64") },
          ],
          structuredContent: {
            state_id: id,
            snapshot_mode: "full",
            app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
            window: { window_id: 100, title: "Demo", bounds: [0, 0, 100, 80] },
            elements: [{ index: 0, role: "button", title: "Alpha", bounds: [10, 10, 20, 20], actions: ["press"] }],
            text: `tree ${id}`,
          },
        };
      }
      return { content: [{ type: "text", text: "{}" }], structuredContent: {} };
    },
  };
  return {
    bridge,
    calls,
    emittedText,
    emittedStructured,
    queue,
    pushFrames(...frames) {
      queue.push(...frames);
    },
  };
}

let mock = makeMock();
globalThis[Symbol.for("zcode.node-repl.computer-use-bridge")] = mock.bridge;
globalThis.nodeRepl = {
  write(text) {
    mock.emittedText.push(text);
  },
  emitStructuredResult(result) {
    mock.emittedStructured.push(result);
  },
};

function resetScenario() {
  try { fs.rmSync(cachePath); } catch {}
  mock = makeMock();
  globalThis[Symbol.for("zcode.node-repl.computer-use-bridge")] = mock.bridge;
}

async function freshCell() {
  importSeq += 1;
  const mod = await import(pathToFileURL(clientPath).href + `?cell=${importSeq}`);
  await mod.setupComputerUseRuntime({ globals: globalThis });
  return globalThis.agent.computerUse;
}

async function bindApp(cua) {
  const app = await cua.getApp("Demo");
  mock.calls.length = 0;
  mock.emittedText.length = 0;
  mock.emittedStructured.length = 0;
  return app;
}

const stateCalls = () => mock.calls.filter((c) => c.method === "get_app_state");
const imageEmits = () =>
  mock.emittedStructured.filter(
    (r) => Array.isArray(r?.content) && r.content.some((b) => b.type === "image"),
  ).length;

// 1. Baseline digest persists across cells; waitForChange returns changed on first capture.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  const shot = await app.getScreenshot({ emit: false });
  check("getScreenshot returns baseline bytes", shot.length === Buffer.from("frame-A").length, shot.length);
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const entry = Object.values(cache.bindings)[0];
  check("baseline digest persisted in client cache", typeof entry?.lastScreenshotDigest === "string" && entry.lastScreenshotDigest.length > 0, JSON.stringify(Object.keys(entry ?? {})));

  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B");
  const out = await app.click(0, { observeAfter: { waitForChange: true }, emit: false });
  const calls = stateCalls();
  check(
    "waitForChange fast path: one capture, changed, pixelOnly args",
    calls.length === 1 &&
      calls[0].args.disable_diffing === true &&
      calls[0].args.include_screenshot === true &&
      calls[0].args.tree_shown_to_model === false &&
      typeof out?.state === "string" &&
      out.state.includes("pixel_only") &&
      out.state.includes("pixels: changed after") &&
      out.state.includes("(1 capture)") &&
      Buffer.from(out.screenshot ?? []).toString() === "frame-B",
    `calls=${calls.length} state=${String(out?.state).split("\n").slice(-1)[0]}`,
  );
  check("emit:false suppresses observation text/image output", mock.emittedText.length === 0 && imageEmits() === 0, `text=${mock.emittedText.length} images=${imageEmits()}`);
}

// 2. Unchanged → changed: polls until the frame changes, emits only the final frame.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-A", "frame-A", "frame-B");
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 400, pollMs: 5 } } });
  const calls = stateCalls();
  check(
    "polls unchanged frames then returns on change (3 captures)",
    calls.length === 3 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("(3 captures)") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-B",
    `calls=${calls.length} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
  check(
    "emits exactly once (text + one image result) after polling",
    mock.emittedText.length === 1 &&
      mock.emittedText[0].includes("pixel_only") &&
      imageEmits() === 1,
    `text=${mock.emittedText.length} imageEmits=${imageEmits()} totalStructured=${mock.emittedStructured.length}`,
  );
}

// 3. Timeout while unchanged: returns latest frame with unchanged note.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-A", "frame-A", "frame-A", "frame-A", "frame-A");
  const t0 = Date.now();
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 60, pollMs: 25 } }, emit: false });
  const elapsed = Date.now() - t0;
  check(
    "waitForChange timeout returns unchanged note and bounds loop",
    out?.state?.includes("pixels: unchanged after") &&
      out.state.includes("capture") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-A" &&
      elapsed >= 55 && elapsed < 400,
    `elapsed=${elapsed} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
}

// 4. No previous frame baseline: one capture, captured note.
{
  resetScenario();
  const cua = await freshCell();
  const app = await bindApp(cua);
  mock.pushFrames("frame-only");
  const out = await app.click(0, { observeAfter: { waitForChange: true }, emit: false });
  check(
    "no baseline: single capture with captured note",
    stateCalls().length === 1 &&
      out?.state?.includes("pixels: captured") &&
      out.state.includes("no previous frame baseline") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-only",
    out?.state?.split("\n").slice(-1)[0],
  );
}

// 5. timeoutMs=0 stops after first unchanged capture.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-A", "frame-A", "frame-A");
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 0 } }, emit: false });
  check(
    "timeoutMs=0: exactly one capture",
    stateCalls().length === 1 && out?.state?.includes("pixels: unchanged after") && out.state.includes("(1 capture)"),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
}

// 6. waitForChange implies pixelOnly even when screenshot:true is also passed; AX tree is not fetched.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B");
  const out = await app.click(0, { observeAfter: { screenshot: true, waitForChange: true }, emit: false });
  const calls = stateCalls();
  check(
    "waitForChange implies pixelOnly (tree_shown_to_model=false, force full pixel path)",
    calls.length === 1 &&
      calls[0].args.disable_diffing === true &&
      calls[0].args.include_screenshot === true &&
      calls[0].args.tree_shown_to_model === false &&
      out?.state?.startsWith("pixel_only:"),
    JSON.stringify(calls[0]?.args),
  );
}

// 7. Default click stays behavior-identical (no observation, no loop).
{
  resetScenario();
  const cua = await freshCell();
  const app = await bindApp(cua);
  const out = await app.click(0, { emit: false });
  check("default click unchanged", out === undefined && mock.calls.length === 1 && mock.calls[0].method === "left_click", JSON.stringify(mock.calls.map((c) => c.method)));
}

// 8. waitForChange on getScreenshot-only binding without prior tree observation (elements not fetched).
//    Also verifies baseline updates after the waited frame: a second waitForChange compares against the new frame.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B");
  await app.click(0, { observeAfter: { waitForChange: true }, emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-B", "frame-C");
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 300, pollMs: 5 } }, emit: false });
  check(
    "baseline is updated after waited frame (next wait detects change on 2nd capture)",
    stateCalls().length === 2 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("(2 captures)") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-C",
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-1)[0]}`,
  );
}

// 9. ROI diff ignores full-window changes outside the ROI, then detects change inside ROI.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  const outside = makePng(100, 80, [{ x: 0, y: 0, w: 15, h: 15, color: [255, 255, 255, 255] }]);
  const inside = makePng(100, 80, [{ x: 30, y: 30, w: 20, h: 20, color: [255, 255, 255, 255] }]);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  const cache = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  const entry = Object.values(cache.bindings)[0];
  check("PNG baseline bytes persisted for ROI", typeof entry?.lastScreenshotPng === "string" && entry.lastScreenshotPng.length > 0, JSON.stringify(Object.keys(entry ?? {})));
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames(outside, outside, inside);
  const out = await app.click(0, { observeAfter: { waitForChange: { roi: [25, 25, 30, 30], timeoutMs: 500, pollMs: 5 } }, emit: false });
  check(
    "ROI ignores outside changes, detects inside change (3 captures)",
    stateCalls().length === 3 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("roi 30x30") &&
      out.state.includes("changed 400/900px") &&
      Buffer.from(out?.screenshot ?? []).equals(inside),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-2).join(" | ")}`,
  );
}

// 10. Coordinate click + roi:true maps a 64x64 target ROI and adds receipt state.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  const outside = makePng(100, 80, [{ x: 0, y: 0, w: 10, h: 10, color: [255, 255, 255, 255] }]);
  const inside = makePng(100, 80, [{ x: 45, y: 35, w: 10, h: 10, color: [255, 255, 255, 255] }]);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames(outside, outside, inside);
  const out = await app.click([50, 40], { observeAfter: { waitForChange: { roi: true, timeoutMs: 500, pollMs: 5 } }, emit: false });
  check(
    "coordinate target ROI maps 64x64 and reports receipt",
    stateCalls().length === 3 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("roi 64x64") &&
      out.state.includes("receipt:") &&
      out.state.includes("dispatch_status=accepted") &&
      out.state.includes("action_sent=true"),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-3).join(" | ")}`,
  );
}

// 11. Element click + roi:true maps element bounds relative to window bounds.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  const outside = makePng(100, 80, [{ x: 60, y: 60, w: 10, h: 10, color: [255, 255, 255, 255] }]);
  const inside = makePng(100, 80, [{ x: 12, y: 12, w: 8, h: 8, color: [255, 255, 255, 255] }]);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames(outside, outside, inside);
  const out = await app.click(0, { observeAfter: { waitForChange: { roi: true, timeoutMs: 500, pollMs: 5 } }, emit: false });
  check(
    "element target ROI maps bounds into screenshot pixels",
    stateCalls().length === 3 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("roi 20x20") &&
      Buffer.from(out?.screenshot ?? []).equals(inside),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-2).join(" | ")}`,
  );
}

// 12. stableMs waits through an intermediate flash frame and returns the stable final frame.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  const flash = makePng(100, 80, [{ x: 30, y: 30, w: 20, h: 20, color: [255, 0, 0, 255] }]);
  const finalFrame = makePng(100, 80, [{ x: 30, y: 30, w: 20, h: 20, color: [0, 255, 0, 255] }]);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames(flash, finalFrame, finalFrame);
  const out = await app.click(0, { observeAfter: { waitForChange: { roi: [25, 25, 30, 30], stableMs: 25, timeoutMs: 500, pollMs: 5 } }, emit: false });
  check(
    "stableMs skips flash frame and returns stable final frame (3 captures)",
    stateCalls().length === 3 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("stable 25ms") &&
      out.state.includes("(3 captures") &&
      Buffer.from(out?.screenshot ?? []).equals(finalFrame),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-2).join(" | ")}`,
  );
}

// 13. stableMs timeout while frames keep changing: reports not stable at timeout.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  const a = makePng(100, 80, [{ x: 30, y: 30, w: 20, h: 20, color: [255, 0, 0, 255] }]);
  const b = makePng(100, 80, [{ x: 30, y: 30, w: 20, h: 20, color: [0, 255, 0, 255] }]);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames(a, b, b);
  const out = await app.click(0, { observeAfter: { waitForChange: { roi: [25, 25, 30, 30], stableMs: 80, timeoutMs: 30, pollMs: 5 } }, emit: false });
  check(
    "stableMs timeout reports not stable at timeout",
    stateCalls().length >= 2 &&
      out?.state?.includes("not stable at timeout") &&
      out.state.includes("pixels: changed after"),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-2).join(" | ")}`,
  );
}

// 14. Dynamic background outside ROI: ROI wait times out unchanged, never false-changes.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  const dynamicFrames = Array.from({ length: 10 }, (_, i) =>
    makePng(100, 80, [{ x: 0, y: 0, w: 15, h: 15, color: [10 + i * 20, 20, 30, 255] }]),
  );
  mock.pushFrames(...dynamicFrames);
  const out = await app.click(0, { observeAfter: { waitForChange: { roi: [25, 25, 30, 30], timeoutMs: 25, pollMs: 10 } }, emit: false });
  check(
    "dynamic background outside ROI stays unchanged until timeout",
    stateCalls().length >= 2 &&
      out?.state?.includes("pixels: unchanged after") &&
      out.state.includes("roi 30x30") &&
      out.state.includes("changed 0/900px"),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-2).join(" | ")}`,
  );
}

// 15. ROI without decodable baseline PNG falls back to full-frame digest with explicit note.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  mock.pushFrames("frame-A");
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames("frame-A", "frame-B");
  const out = await app.click(0, { observeAfter: { waitForChange: { roi: true, timeoutMs: 300, pollMs: 5 } }, emit: false });
  check(
    "missing baseline PNG falls back to full-frame digest with note",
    stateCalls().length === 2 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("roi: baseline frame unavailable") &&
      Buffer.from(out?.screenshot ?? []).toString() === "frame-B",
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-3).join(" | ")}`,
  );
}

// 16. Invalid/out-of-bounds explicit ROI falls back to full-frame digest with note.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  const next = makePng(100, 80, [{ x: 0, y: 0, w: 15, h: 15, color: [255, 255, 255, 255] }]);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames(next);
  const out = await app.click(0, { observeAfter: { waitForChange: { roi: [500, 500, 10, 10], timeoutMs: 300, pollMs: 5 } }, emit: false });
  check(
    "out-of-bounds explicit ROI falls back to full-frame digest with note",
    stateCalls().length === 1 &&
      out?.state?.includes("pixels: changed after") &&
      out.state.includes("roi: invalid explicit roi") &&
      Buffer.from(out?.screenshot ?? []).equals(next),
    `calls=${stateCalls().length} tail=${out?.state?.split("\n").slice(-3).join(" | ")}`,
  );
}

// 17. Legacy waitForChange (no roi/stableMs) still returns exact legacy note and ignores PNG decode path.
{
  resetScenario();
  let cua = await freshCell();
  let app = await bindApp(cua);
  const base = makePng(100, 80, []);
  const next = makePng(100, 80, [{ x: 0, y: 0, w: 15, h: 15, color: [255, 255, 255, 255] }]);
  mock.pushFrames(base);
  await app.getScreenshot({ emit: false });
  cua = await freshCell();
  app = await bindApp(cua);
  mock.pushFrames(next);
  const out = await app.click(0, { observeAfter: { waitForChange: { timeoutMs: 300, pollMs: 5 } }, emit: false });
  check(
    "legacy full-frame waitForChange note unchanged when no roi/stableMs",
    stateCalls().length === 1 &&
      /\npixels: changed after \d+ ms \(1 capture\)/.test(out?.state ?? "") &&
      !out.state.includes("roi ") &&
      !out.state.includes("stable "),
    out?.state?.split("\n").slice(-2).join(" | "),
  );
}

try { fs.rmSync(cachePath); } catch {}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
