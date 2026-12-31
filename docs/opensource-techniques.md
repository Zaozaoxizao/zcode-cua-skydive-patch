# 开源 Skydive 替代项目的「最优技术」拆解与选型（2026-12-29）

目标：从 OpenAI Skydive 的开源复刻/替代项目里挑出**在 ZCode CUA 架构下性价比最高**的技术落地，而不是照搬整套系统。
原则：改动必须能实测出明显收益；收益很小、依赖改模型/改 host 协议、或 helper 拿不到所需原语的，不硬改。

## 1. 拆出来的技术对照

| 项目 | 最优技术 | 是否落地 ZCode CUA | 结论/原因 |
| --- | --- | --- | --- |
| **Freefall** | ① 变化门控的连续屏幕流（ScreenCaptureKit 只送变化帧、下采样、带时间戳）② Planner 一行一条命令、每行写完立刻执行 ③ Fast decision model 处理是/否判定 ④ 六段时钟记录 delay ⑤ `Live mode` 单 Realtime 模型听看+工具调用 | 部分：落地「动作后预取一帧」（与动作/观察重叠）+ `waitForChange` 事件等待 | 连续流不在 helper 侧做：Windows native addon 只有一次性 `captureWindowPngVerifiedAsync`（实测 1920×1020 单帧 210–420ms、约 100ms CPU/帧），无 WGC frame-pool ABI；10–15fps 常驻轮询 CPU 占用高（4fps≈30% 单核）且收益不如改模型层。Decision model/六段时钟对 ZCode 文本工具循环不适用。 |
| **MiniSkydive** (MiG-NJU 技术报告) | 系统化三设计：① 感知/执行解耦（VAD+流式 ASR、帧级变化检测，任一事件唤醒执行；动作按行流式执行，新语音立即取消 pending）② 同模型 System 1（关 reasoning 流式出动作）/ System 2（动作后异步验证 + 规划 + run_bash/recall_history）共享上下文 ③ 滚动上下文 + 外部 Computer Memory 按时间区间召回 | 部分：借鉴「感知与执行解耦 / act-first verify-after」——动作后预取帧与观察重叠，`waitForChange` 做动作后验证；System 1/2 与记忆依赖模型推理层，ZCode 客户端改不了模型 | System 1/2、rolling context、Skydive-Arena 等需要模型推理管线配合；在 ZCode 工具调用架构里只能做「动作后验证」这一段。 |
| **OpenSkydive** | 本地等待谓词（`ax_contains` / `ax_absent` / `screen_changed` / `vision`）、后台执行器、视觉 grounding 流式输出坐标闭合即停 | 落地 `waitForChange`（`screen_changed` 的像素 hash 版）；`ax_contains/ax_absent` 不做 | `ax_contains/ax_absent` 需要在 host `get_app_state` strict schema 加字段并转发，且 Chromium UIA 每次 ~0.9s，等待收益低于像素帧 hash；grounding 早停属于模型 API 层，ZCode 没有该接口。 |
| **OpenSky** | 零模型即时命令快路径（本地 ASR/命令语法，`scroll down` 266ms 无截图无模型）+ Live 模型处理复杂任务 + 屏幕变化重判 | 不落地 | ZCode 的动作必须由模型发起 tool call，客户端截不到模型意图；要做需要新工具/改 host schema 与 prompt，属于产品层改造，不在 helper 补丁范围。 |
| **DeskDive** | Rust 原生 ≤25MiB；单一本地 daemon 做权限/确认门；原生 OS 后端（AX + ScreenCaptureKit）；<6ms capture | 不额外落地 | ZCode CUA 已有 controller lease / permission broker / confirm gates；重复一层没有增量收益。 |
| **StarDive / divemakeup / skyphone** 等 | 原生常驻、overlay 标注、Android 流式等 | 不落地 | 没有超出上述系统层的新技术；overlay/Android 不在本机 Windows helper 范围。 |

## 2. 最终落地的两项（代码位置）

### A. Helper 动作后预取帧（Freefall 连续屏幕 + MiniSkydive 解耦感知/执行的「单帧重叠」版）

- `helper-src/windows-helper.js` 的 `createAxWinReadOnlySource`：
  - 新增 `CUA_MUTATING_ACTION_LISTENER` / `noteMutatingActionTime()`：坐标 click/scroll/drag/type/key/paste 等 handler 完成后触发；元素动作走 `markAction`。
  - `startPixelPrefetch()`：仅当最近一次观察是像素模式（`pixelOnly` / `getScreenshot`，`pixelModeUntil` 有效）且最近截图目标存在时，延迟 25ms 后对同 `pid:window` 发起一次 `captureWindowPngVerified`；与上一次预取串行（单飞）；记录 `baseDigest` 与新帧 digest（FNV 双 32 位 + 长度）到 trace。
  - `capture_app` 的 screenshot-only 分支：pixelPrefetch key/bundle/bounds/动作序号一致、未消费、<3s 才 `await` 预取帧；否则 `sourceOptions.captureWindowPngVerified` 现场截图。树+图或纯树观察会清 `pixelModeUntil`/`pixelTarget`，最小化/bounds 变化跳过预取，异常回退现场截图。
  - 测试开关：`%TEMP%/zcode-cua-prefetch-off` 禁用；`%TEMP%/zcode-cua-prefetch-trace.on` 写 JSONL trace。
- 实测收益（配对 12 轮）：`click + observeAfter:{pixelOnly:true}` 中位 560.5→485ms（−13.5%），均值 567.8→489.3ms；`click` 后单独 `getScreenshot()` 仅 −10ms（无重叠空间）。
- 代价：像素模式下每个动作多一次后台窗口截图（约 100ms CPU/帧，仅在动作后触发一次，不是常驻轮询）；窗口身份/bounds/动作序号不匹配自动回退。

### B. Client `observeAfter.waitForChange`（OpenSkydive `screen_changed` 的像素 hash 实现）

- `src/computer-use-client.mjs`：`observePixelUntilChanged()`；每个 binding 缓存 `lastScreenshotDigest`（SHA-1，随 cross-cell JSON 缓存持久化）；动作后 loop screenshot-only 观察，digest 不同立即返回，相同按 `pollMs` 重抓，直到 `timeoutMs`（默认 800ms，clamp 0..5000ms）。
- `pixel_only` 文本追加 `pixels: changed|unchanged after N ms (K captures)` 或 `pixels: captured (... no previous frame baseline)`；`emit` 只在最终帧发一次图片+文本。
- 实测：快 UI 1 capture 即返回；400ms 后才改 DOM 的 Slow 按钮 8/8 拿到最终 `slow-done`（固定 `settleMs:80` 只有 2/4 返回时已变、4/4 后续还在变）；Noop 稳定后 `unchanged` 超时；`timeoutMs` 负数/0/超大与 `pollMs` 负数均 clamp；连发 5 次无错误。

### C. `waitForChange v2`（2026-12-31，opt-in ROI / stable / receipt）

- 新增 `roi: true | "target" | [x,y,w,h] | {x,y,width,height}`：只比较目标元素/坐标附近的截图区域；坐标目标默认 64×64（`roiRadius` 可调）。截图可以是 JPEG（host 会转码）或 PNG；内置轻量 JPEG baseline 解码器，只对 ROI 覆盖的 Y/Cb/Cr 块做 IDCT，其他块只走 Huffman 解析。
- `stableMs`：首次变化后继续观察，确认 ROI 稳定一段时间再返回，过滤闪烁/中间帧；`pixelThreshold`（默认 12）和 `minChangedRatio`（默认 0.002）控制像素差分灵敏度。
- 返回文本带 `receipt: dispatch_status=... action_sent=...`（工具返回值有收据时）。
- 真实 Edge 测试（详细数据在仓库 `test/waitchange-v2-real-*.json`）：
  - 静态 Alpha：ROI 比整窗 SHA-1 多约 65ms（+10%），没有速度收益。
  - 动态背景、目标不变化：旧整窗 5/5 误报 `changed`；ROI 5/5 正确 `unchanged`。
  - 目标 800ms 后变化 + 动态背景：旧路径 4/4 返回中间灰点；ROI+`stableMs:200` 4/4 返回最终绿点（3 captures，中位约 2.0s vs 旧约 0.69s）。
  - 红→绿闪烁：旧路径 4/4 返回红色中间帧；ROI+`stableMs:250` 4/4 返回最终绿点（中位约 2.18s）。
  - 极慢 2.5s 目标：`stableMs:200` 仍可能在 1.3s 返回红色中间帧；`stableMs` 只过滤短闪，不保证任意晚的终态。
- 结论：作为**默认关闭的正确性增强**保留；动态背景需要过滤时显式用 ROI，短闪烁再加 `stableMs`；不要把它当静态提速项，也不要用于持续移动目标。


## 3. 为什么不做常驻「持续帧流」

Windows helper 只能调用 native addon 的 `captureWindowPngVerifiedAsync` / `captureMonitorPngAsync`（一次性、整窗/整屏、返回 PNG）：

| 探测 | 结果 |
| --- | --- |
| `captureWindowPngVerifiedAsync`（Edge 1920×1020，直接 Node 调 addon，12 次） | 205.9–265.2 ms/帧 |
| `captureMonitorPngAsync` 全屏 1920×1080（8 次） | 227–269 ms/帧（小区域 bounds 不被支持，直接返回 error） |
| 连续 30 帧 CPU 成本（helper 进程内） | 用户态+内核态合计约 101 ms CPU/帧；30 帧耗时 12.5s |
| addon 导出 | 没有 start/stop stream、frame pool、event/change callback；只有 request/response 截图 |

结论：在 addon 之外做「4fps 常驻抓帧」会持续占 ~30% 单核且每帧仍 200ms+ 新鲜度上限，收益远小于成本 → 不做；改做「动作后只预取一帧」（有动作才触发，成本 1 帧/动作），抓住最常用的动作→截图路径。

## 4. 测试清单（本轮新增）

- `node test/mock.test.mjs`：16/16（原有）。
- `node test/pipeline.test.mjs`：12/12（waitForChange 快/慢/超时/无基线/timeout=0/隐含 pixelOnly/emit 一次/跨 cell digest 持久/默认 click 不变）。
- 真实 Edge 基准：
  - `test/bench-baseline.json` / `test/bench-baseline-isolated.json`（改动前）
  - `test/bench-ab-pipeline.json`（配对 A/B 预取关闭 vs 开启 12+8 轮）
  - `test/bench-functional.json`（waitForChange 快/慢/Noop/边界/连发/陈旧/模式切换）
  - `test/prefetch-trace.jsonl`（本轮 trace 存档：56 start / 56 done / 55 used / 0 error / 0 miss）

## 5. 接近 178ms 的「持续帧流 + 流式多模态模型 + 事件驱动 host」蓝图与可行性

178ms 是 Skydive 演示里「看到方块出现→鼠标点中」的感知-动作回路，大致拆成：
持续屏幕帧 16–50ms（WGC/DXGI 采集 + 低延迟编码/WebRTC）→ 流式多模态模型直接收画面/音频 token 并流式输出动作 token 约 100–120ms（第一动作不等长 CoT）→ 本地下发输入+回读 10–30ms。

### 5.1 落地到 ZCode 的具体做法

1. **原生持续帧流服务**（新增原生组件，不能靠现有 addon）
   - Windows 侧用 `Windows.Graphics.Capture`（`Direct3D11CaptureFramePool` + `GraphicsCaptureSession`，per-window）或 `IDXGIOutputDuplication`（全屏可见桌面），GPU 拷贝/缩放（D3D11 Video Processor / MFT）后写入 2–3 槽环形缓冲：`{seq, timestamp, windowId, pid, bounds, dpi, BGRA/JPEG/NV12}`；`FrameArrived` 用事件唤醒订阅者；对外用命名管道 / localhost WebSocket / 共享内存 + Win32 Event 提供“最新帧”与“等待 seq 变化”。
   - 现有 `ax_native.node` 只有请求式 `captureWindowPngVerifiedAsync` / `captureMonitorPngAsync`（220ms+/帧，~100ms CPU/帧），没有 start/stop stream 或 frame-pool ABI，且未随包提供 addon 源码；所以必须另写一个 C++/Rust/C# 常驻 exe（或 N-API addon）。
   - 预期：30–60fps 单帧采集 <5ms，常驻 CPU 低（GPU 缩放/编码时更低）。

2. **Helper 接入帧流（事件驱动观测）**
   - helper 对当前目标窗口订阅帧流；`capture_app`/`getScreenshot` 直接读最新帧（返回 `frame_seq/age_ms`，可设最大允许年龄，如 100ms）。截图路径从 350–500ms 降到 IPC + 读缓存 ~10–30ms。
   - `markAction` 记录动作开始/完成的 `frame_seq`；动作后观察订阅 `seq > actionSeq` 的第一帧（30fps 下 16–33ms，60fps 下 8–16ms），天然就是 `waitForChange` 的事件版，不再需要 80ms settle、预取猜测和轮询。
   - AX 侧用 UIA 事件（`StructureChanged` / `PropertyChanged` / `TextChanged`，`AddAutomationEventHandler`）维护增量元素树；`getAXState` 读缓存并等目标条件（`ax_contains/ax_absent`）命中事件，替代 Chromium 每次 0.8–1s 全树重抓。

3. **Host 改成事件驱动**
   - `node-repl-host` 仍保留 MCP 工具面（模型无感），内部改为状态缓存 + 事件等待：`get_app_state` 读 helper 最新帧/增量树；动作结果可立即附带下一次观察 token；`wait_until`/`await_change` 作为可选字段透传到 helper（需改 zod strict schema + helper params，重启 ZCode 生效），满足条件（帧 seq 变化 / 像素 hash 变化 / AX 谓词）立即返回，删除固定 300ms `ActionSettler.defer/wait` 与 fingerprint 轮询（仅保留超时兜底）。
   - 这一步只能把**工具层**压到“动作下发 10–150ms + 下一帧 16–33ms + IPC 20–50ms”。模型每次仍要走一次 LLM 文本/工具回合（当前 ZCode 文本模型通常 0.5s–数秒），所以端到端仍达不到 178ms。

4. **流式多模态模型（178ms 的必要条件）**
   - 需要把帧流 + 音频流直接送进一个 Realtime/流式多模态模型（OpenAI Realtime/WebRTC、Gemini Live，或本地小模型），模型流式输出动作指令（token/JSON 行），host 边收边执行、新语音/画面可打断——即 MiniSkydive 的 System 1 + 全双工设计。
   - ZCode 现有架构做不到：聊天 agent 的模型调用是离散 chat/tool 回合，不能持续注入音视频 token，模型不能“看到新帧就接着说”，也没有插件接口可替换成 Realtime 模型。
   - 可行路径：写独立 sidecar 桌面 agent（类似 MiniSkydive/Freefall），复用上面的帧流 + helper 执行器 + Realtime 模型会话。
   - 预期延迟：公开 Realtime API（云端）现实可到 ~300ms–1s；本地小模型做受限反射任务可 <178ms，但没有通用桌面理解。目标 178ms 通用任务需要 Skydive 同款闭源低延迟模型推理栈 + 流式动作输出。

### 5.2 可行性结论

| 层级 | 能不能做 | 说明 |
| --- | --- | --- |
| 事件驱动 host/helper 观测（无连续帧流） | ✅ 可做（中等工作量） | 需改 host schema/工具循环 + helper；工具层可从 ~500ms 降到 ~200–300ms，端到端仍受 LLM 回合限制 |
| 持续帧流（WGC/DXGI 原生服务） | ✅ 可做（较大工作量） | 现有 addon 无流式 ABI，要新增原生 exe/addon；完成后像素循环可从 ~485ms 降到 ~200–300ms（动作 150ms + 下一帧 20–50ms + IPC/编码 50ms） |
| 流式多模态模型 + 178ms 端到端 | ⚠️ 只能在独立 sidecar 做，公开 API 现实 ~300ms–1s | ZCode 聊天循环无法承载；178ms 需要闭源同级模型+推理栈 |
| 纯 JS 在 helper 内做常驻 4–15fps 连续帧流 | ❌ 不做 | 实测单帧 220–420ms、~100ms CPU/帧，4fps≈30% 单核且仍有 200ms+ 新鲜度上限；性价比不成立 |

## 6. WGC 原生帧流实测结论（2026-12-29，本机）

按“先做优化再实测”的要求，已实现并安装原生 `wgc_stream.exe`（`native/wgc-stream`）+ 探针（`native/wgc-probe`），helper 集成放在 opt-in 开关后（默认关闭，保持已验证的预取/waitForChange 路径）。

实测：
- 探针：静态/后台 Edge 窗口 WGC 只产生 0–4fps；前台动画窗口 140–144fps；无拷贝回调 CPU 0.3–0.8% 单核；10fps 拷贝 1.25–1.56% 单核；拷贝 wall 15–18ms；全分辨率 PNG 编码 23–34ms；工作集 35–57MB。
- 原生服务 `/frame`（动画窗口）：全分辨率 46–74ms，`after_ms+25`+1280 缩放 105–124ms。
- 集成问题：① 同一窗口只允许一个生效的 WGC 捕获会话，帧流占着时 stateless 回退截图会失败（需先 `/stop`）；② 后台/被遮挡窗口不下发帧，服务需快速 409 回退；③ CUA/PostMessage 点击会让持久会话的 `FrameArrived` 停止派发，重新建会话仍可收帧（推测与 DWM/Chromium surface 重建有关，缺原生会话恢复）；④ 1.4MB 全分辨率 PNG 经 host sharp 解码/缩放/JPEG 后 `getScreenshot` 反而 ~1.2s（原 stateless ~0.4s）。
- 结论：当前架构下 WGC 帧流没有可靠净收益，默认不启用（`ZCODE_CUA_WGC_STREAM_ENABLE=1` 或 `~/.zcode/cua-skydive/wgc-stream.enable` 才开启）；保留探针/服务与回退路径作为后续迭代基础（若要继续：原生 JPEG 1280 输出避免 host 重编码 + 点击后自动重建 WGC 会话 + 原生 UIA 事件缓存）。
