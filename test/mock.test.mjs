// Mock-bridge regression test for the Skydive-style client optimizations.
// Run: node test/mock.test.mjs
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const clientPath = process.env.CUA_CLIENT_PATH
  ? path.resolve(process.env.CUA_CLIENT_PATH)
  : path.join(
      os.homedir(),
      ".zcode/cli/plugins/cache/zcode-plugins-official/computer-use/0.6.6/scripts/computer-use-client.mjs",
);
const cachePath = path.join(os.tmpdir(), `zcode-cua-client-${process.pid}.json`);
try { fs.rmSync(cachePath); } catch {}

let importSeq = 0;
const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  — " + detail : ""}`);
};

function makeMock() {
  const calls = [];
  const emitted = [];
  let nextState = {
    state_id: "s-1",
    snapshot_mode: "full",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: [{ index: 0, role: "button", title: "OK", value: "ok", actions: ["press"] }],
    text: "app: demo\nwindow: Demo\nelements (1):\n [0] button OK",
  };
  let nextResponse = null;
  const bridge = {
    documentationRoot: root,
    assertAvailable() {},
    async call(method, args) {
      calls.push({ method, args: JSON.parse(JSON.stringify(args)) });
      if (method === "get_app_state" && nextResponse) {
        const r = nextResponse;
        nextResponse = null;
        return r;
      }
      if (method === "get_app_state") {
        const s = nextState;
        return {
          content: [{ type: "text", text: s.text }],
          structuredContent: { ...s },
        };
      }
      if (method === "left_click" || method === "select_text") {
        return {
          content: [{ type: "text", text: '{"action_sent":true,"dispatch_status":"accepted"}' }],
          structuredContent: { action_sent: true, dispatch_status: "accepted" },
        };
      }
      return { content: [{ type: "text", text: "{}" }], structuredContent: {} };
    },
  };
  return {
    bridge,
    calls,
    emitted,
    setNextState(s) { nextState = s; },
    setNextResponse(r) { nextResponse = r; },
  };
}

let mock = makeMock();
globalThis[Symbol.for("zcode.node-repl.computer-use-bridge")] = mock.bridge;
globalThis.nodeRepl = {
  write(text) { mock.emitted.push(text); },
  emitStructuredResult() {},
};

async function freshCell() {
  mock.calls.length = 0;
  mock.emitted.length = 0;
  importSeq += 1;
  const mod = await import(pathToFileURL(clientPath).href + `?cell=${importSeq}`);
  await mod.setupComputerUseRuntime({ globals: globalThis });
  return globalThis.agent.computerUse;
}

// 1. First bind does one hidden full capture; first getAXState forces full too.
{
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  const bindCalls = mock.calls.filter((c) => c.method === "get_app_state");
  check(
    "首次 getApp 做一次隐藏全量绑定抓取",
    bindCalls.length === 1 &&
      bindCalls[0].args.disable_diffing === true &&
      bindCalls[0].args.tree_shown_to_model === false,
    JSON.stringify(bindCalls[0]?.args),
  );
  mock.calls.length = 0;
  const s = await app.getAXState({ emit: false });
  check(
    "首次 getAXState 仍强制全量",
    mock.calls.length === 1 && mock.calls[0].args.disable_diffing === true && s.includes("button OK"),
    JSON.stringify(mock.calls[0]?.args),
  );
}

// 2. Next cell: getApp hits persistent cache with zero broker calls.
{
  mock.setNextState({
    state_id: "s-2",
    snapshot_mode: "delta",
    base_state_id: "s-1",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: [{ index: 0, role: "button", title: "OK", value: "ok", actions: ["press"] }],
    text: "delta: [0] button OK enabled",
  });
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  check("跨 cell getApp 命中缓存（0 次 broker 调用）", mock.calls.length === 0, `calls=${mock.calls.length}`);
  mock.calls.length = 0;
  const s = await app.getAXState({ emit: false });
  check(
    "跨 cell getAXState 允许 delta（baseline 匹配）",
    mock.calls.length === 1 &&
      mock.calls[0].args.disable_diffing === undefined &&
      s.includes("delta: [0]"),
    JSON.stringify(mock.calls[0]?.args),
  );
}

// 3. Baseline mismatch -> client retries with full capture.
{
  mock.setNextState({
    state_id: "s-3",
    snapshot_mode: "delta",
    base_state_id: "s-999", // helper baseline moved elsewhere
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: [{ index: 0, role: "button", title: "OK", value: "ok", actions: ["press"] }],
    text: "unrelated delta",
  });
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  check("缓存命中仍无 broker 调用", mock.calls.length === 0);
  mock.calls.length = 0;
  const origCall = mock.bridge.call;
  let count = 0;
  mock.bridge.call = async (method, args) => {
    if (method === "get_app_state") {
      count += 1;
      if (count === 2) {
        mock.calls.push({ method, args: JSON.parse(JSON.stringify(args)) });
        return {
          content: [{ type: "text", text: "full refreshed tree" }],
          structuredContent: {
            state_id: "s-4",
            snapshot_mode: "full",
            app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
            window: { window_id: 100, title: "Demo" },
            elements: [{ index: 0, role: "button", title: "OK", value: "ok", actions: ["press"] }],
            text: "full refreshed tree",
          },
        };
      }
    }
    return await origCall(method, args);
  };
  try {
    const s = await app.getAXState({ emit: false });
    const stateCalls = mock.calls.filter((c) => c.method === "get_app_state");
    check(
      "base_state_id 不匹配时升级为全量重抓",
      stateCalls.length === 2 &&
        stateCalls[0].args.disable_diffing === undefined &&
        stateCalls[1].args.disable_diffing === true &&
        (s.includes("full refreshed tree") || s.includes("mode=no_change")),
      `calls=${stateCalls.length} text=${s.slice(0, 40)}`,
    );
  } finally {
    mock.bridge.call = origCall;
  }
}

// 4. click({observeAfter:true}) fuses action + post-action delta in one call; default unchanged.
{
  mock.setNextState({
    state_id: "s-6",
    snapshot_mode: "no_change",
    base_state_id: "s-4",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: [{ index: 0, role: "button", title: "OK", value: "ok", actions: ["press"] }],
    text: "full refreshed tree",
  });
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  mock.calls.length = 0;
  const out = await app.click(0, { observeAfter: true, settleMs: 0 });
  check(
    "click observeAfter 合并动作与观察",
    mock.calls.length === 2 &&
      mock.calls[0].method === "left_click" &&
      !("observeAfter" in mock.calls[0].args) &&
      mock.calls[1].method === "get_app_state" &&
      typeof out === "string" &&
      out.includes("full refreshed tree") &&
      mock.emitted.some((t) => t.includes("full refreshed tree")),
    JSON.stringify(mock.calls.map((c) => c.method)),
  );
  mock.calls.length = 0;
  const plain = await app.click(0);
  check(
    "默认 click 行为不变（只发动作，返回 undefined）",
    plain === undefined && mock.calls.length === 1 && mock.calls[0].method === "left_click",
    `calls=${mock.calls.length}`,
  );
}

// 5. getScreenshot invalidates treeSeen across cells -> next getAXState forces full.
{
  mock.setNextResponse({
    content: [
      { type: "text", text: "app: demo\nwindow: Demo" },
      { type: "image", data: Buffer.from("png").toString("base64") },
    ],
    structuredContent: {
      state_id: "s-7",
      snapshot_mode: "delta",
      base_state_id: "s-6",
      app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
      window: { window_id: 100, title: "Demo" },
      elements: [{ index: 0, role: "button", title: "OK", value: "ok", actions: ["press"] }],
      text: "app: demo\nwindow: Demo",
    },
  });
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  mock.calls.length = 0;
  const bytes = await app.getScreenshot({ emit: false });
  check("getScreenshot 返回图片字节", bytes instanceof Uint8Array && bytes.length === 3, String(bytes?.length));
  mock.setNextState({
    state_id: "s-8",
    snapshot_mode: "full",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: [{ index: 0, role: "button", title: "OK", value: "ok", actions: ["press"] }],
    text: "full after screenshot",
  });
  const cua2 = await freshCell();
  const app2 = await cua2.getApp("Demo");
  mock.calls.length = 0;
  await app2.getAXState({ emit: false });
  check(
    "仅截图后跨 cell 仍强制下棵树全量",
    mock.calls.length === 1 && mock.calls[0].args.disable_diffing === true,
    JSON.stringify(mock.calls[0]?.args),
  );
}

// 6. app-not-running invalidates cache; next getApp re-resolves.
{
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  mock.setNextResponse({
    isError: true,
    content: [
      { type: "text", text: JSON.stringify({ code: "launch_failed", message: "target app is not running" }) },
    ],
  });
  let threw = false;
  try { await app.getAXState({ emit: false }); } catch { threw = true; }
  mock.calls.length = 0;
  mock.setNextState({
    state_id: "s-9",
    snapshot_mode: "full",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: [],
    text: "re-bound",
  });
  await cua.getApp("Demo");
  check(
    "app not running 时清缓存并重新绑定",
    threw && mock.calls.filter((c) => c.method === "get_app_state").length === 1,
    `threw=${threw} calls=${mock.calls.length}`,
  );
}

try { fs.rmSync(cachePath); } catch {}
// 7. selectText across cells can still resolve text from persisted elementValues.
{
  mock.setNextState({
    state_id: "s-10",
    snapshot_mode: "full",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: [{ index: 0, role: "entry", title: "Name", value: "hello world", actions: ["set_value"] }],
    text: "app: demo\n [0] entry Name value=hello world",
  });
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  await app.getAXState({ emit: false });
  const cua2 = await freshCell();
  const app2 = await cua2.getApp("Demo");
  mock.calls.length = 0;
  await app2.selectText(0, "world");
  const sel = mock.calls.find((c) => c.method === "select_text");
  check(
    "跨 cell selectText 仍能用缓存 value 定位",
    !!sel && Array.isArray(sel.args.text_range) && sel.args.text_range[0] === 6 && sel.args.text_range[1] === 5,
    JSON.stringify(sel?.args?.text_range),
  );
}

// 8. Client-side index-safe compression for ordinary full-tree responses (any app).
{
  const baseEls = Array.from({ length: 10 }, (_, i) => ({
    index: i,
    role: "text",
    title: `row ${i}`,
    value: `v${i}`,
    actions: [],
  }));
  const baseText = `app: demo\nwindow: Demo\nelements (10):\n${baseEls.map((e) => ` [${e.index}] text ${e.title}`).join("\n")}`;
  mock.setNextState({
    state_id: "s-20",
    snapshot_mode: "full",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: baseEls,
    text: baseText,
  });
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  await app.getAXState({ emit: false });
  const changedEls = baseEls.map((e) => (e.index === 3 ? { ...e, title: "row 3 changed", value: "v3 changed" } : e));
  mock.setNextState({
    state_id: "s-21",
    snapshot_mode: "delta", // host may keep delta mode while falling back to full tree text
    base_state_id: "s-20",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: changedEls,
    text: `app: demo\nwindow: Demo\nelements (10):\n${changedEls.map((e) => ` [${e.index}] text ${e.title}`).join("\n")}`,
  });
  const cua2 = await freshCell();
  const app2 = await cua2.getApp("Demo");
  const s = await app2.getAXState({ emit: false });
  check(
    "客户端把同索引整树响应压成增量",
    s.includes("mode=delta") && s.includes("row 3 changed") && s.includes("~ [3]") && !s.includes("elements (10):"),
    s.slice(0, 100).replace(/\n/g, " | "),
  );
  const freshEls = [...changedEls, { index: 10, role: "text", title: "row 10", value: "v10", actions: [] }];
  mock.setNextState({
    state_id: "s-22",
    snapshot_mode: "full",
    app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
    window: { window_id: 100, title: "Demo" },
    elements: freshEls,
    text: `app: demo\nwindow: Demo\nelements (11):\n${freshEls.map((e) => ` [${e.index}] text ${e.title}`).join("\n")}`,
  });
  const cua3 = await freshCell();
  const app3 = await cua3.getApp("Demo");
  const s3 = await app3.getAXState({ emit: false });
  check("元素数量变化时保持整树不压", s3.includes("elements (11):"), s3.slice(0, 80).replace(/\n/g, " | "));
}

// 9. pixelOnly observeAfter skips the AX refresh and returns fresh pixels only.
{
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  mock.calls.length = 0;
  mock.setNextResponse({
    content: [
      { type: "text", text: "pixel tree ignored" },
      { type: "image", data: Buffer.from("png").toString("base64") },
    ],
    structuredContent: {
      state_id: "s-23",
      snapshot_mode: "no_change",
      base_state_id: "s-22",
      app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
      window: { window_id: 100, title: "Demo" },
      elements: [],
      text: "pixel tree ignored",
    },
  });
  const out = await app.click(0, { observeAfter: { pixelOnly: true }, emit: false });
  const stateCall = mock.calls.find((c) => c.method === "get_app_state");
  check(
    "pixelOnly 动作后只取像素不走整树",
    mock.calls.some((c) => c.method === "left_click") &&
      stateCall?.args.disable_diffing === true &&
      stateCall?.args.include_screenshot === true &&
      stateCall?.args.tree_shown_to_model === false &&
      typeof out?.state === "string" &&
      out.state.includes("pixel_only") &&
      out.screenshot instanceof Uint8Array &&
      out.screenshot.length === 3,
    JSON.stringify(stateCall?.args),
  );
}

// 10. getScreenshot right after an action still uses the screenshot-only fast path.
{
  const cua = await freshCell();
  const app = await cua.getApp("Demo");
  mock.calls.length = 0;
  await app.click(0);
  mock.setNextResponse({
    content: [
      { type: "text", text: "shot tree" },
      { type: "image", data: Buffer.from("png").toString("base64") },
    ],
    structuredContent: {
      state_id: "s-24",
      snapshot_mode: "no_change",
      base_state_id: "s-23",
      app: { pid: process.pid, bundle_id: "C:\\Demo\\demo.exe", name: "Demo" },
      window: { window_id: 100, title: "Demo" },
      elements: [],
      text: "shot tree",
    },
  });
  const bytes = await app.getScreenshot({ emit: false });
  const stateCall = mock.calls.find((c) => c.method === "get_app_state");
  check(
    "动作后 getScreenshot 仍走像素快路径",
    stateCall?.args.disable_diffing === true &&
      stateCall?.args.tree_shown_to_model === false &&
      stateCall?.args.include_screenshot === true &&
      bytes instanceof Uint8Array &&
      bytes.length === 3,
    JSON.stringify(stateCall?.args),
  );
}

try { fs.rmSync(cachePath); } catch {}
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
