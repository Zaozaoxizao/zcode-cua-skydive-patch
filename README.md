# ZCode Skydive（zcode-cua-skydive-patch）

> 基于 OpenAI Skydive「常驻状态 + 动作即观察 + 像素优先」理念、专为 ZCode 原生电脑控制（Computer Use）打造的低延迟优化补丁：**跨代码格记住界面、只报告变化、动作后顺手拍好下一帧、慢界面等到画面变了再返回**。

> [!IMPORTANT]
> **非官方二次开发声明（先读）**
> - 本项目是个人对 ZCode 内置 Computer Use 的二次优化/研究补丁，**不是 ZCode 官方项目**，与 ZCode、OpenAI、ChatGPT 没有任何隶属、赞助、授权或背书关系。
> - `src/computer-use-client.mjs` 与 `helper-src/windows-helper.js` 是 **ZCode 官方插件/helper 文件的修改版本**，原始版权归 ZCode 及其权利人所有，**不属于本项目 MIT 许可的授权范围**；它们仅作为补丁分发和技术研究参考。使用、修改或再分发前请确认你拥有合法的 ZCode 许可并遵守其用户协议；如权利人要求，会立即移除相关内容。
> - 本项目原创的安装/补丁脚本、Rust 源码、测试和文档采用 MIT 许可；完整版权归属、许可范围和第三方内容说明见 [LICENSE](LICENSE) 与 [NOTICE.md](NOTICE.md)。OpenAI Skydive 仅作为理念参考，本项目不包含其源码（其本身未开源）。
> - 本项目按「现状」提供，不提供任何担保，不对使用造成的损失承担责任；请勿用于未授权设备或违反法律法规、软件条款的用途。

## 这个项目是什么？

**ZCode Skydive 是一个专为 ZCode 原生 Computer Use 优化的低延迟补丁项目**：借鉴 OpenAI Skydive 的设计理念，不换模型、不换工具接口、不抢焦点，只把「看 → 想 → 点 → 再看」里重复的等待和整树重传减掉。

**先说结果——ZCode 自带电脑控制（首次补丁对比基线） vs 最终版 ZCode Skydive 数据对比：**

| 对比项 | ZCode 自带电脑控制（首次对比基线） | 最终版 ZCode Skydive（当前默认） |
| --- | --- | --- |
| 界面文本长度 | 点击/滚动后返回整棵树 **22,500 字符** | 只回变化 **约 726~763 字符（−97%）** |
| 点击 + 读界面树 | **1.4~1.5s**，返回 **22.5k 全文** | **1.43s**，返回 **726 字符 delta**（速度持平，文本 −97%） |
| 点击 + 看像素（关键提速） | **1.45~1.81s** | **中位 485ms**（约 **3.0~3.7× 更快**；关闭预取 560.5ms） |
| 动作后单抓一张图 | **1312ms** | **296ms（约 4.4× 更快）** |
| 慢界面（400ms 后才更新） | 固定等 80ms：**仅 2/4 抓到最终态** | `waitForChange`：**8/8 抓到最终态** |
| 纯点击（不观察） | 134~453ms | **约 140ms**（基本持平） |
| 元素滚动 + 观察 | **1359ms**，返回 **full 22.5k 全文** | **1348ms**，返回 **763 字符 delta**（文本 −97%） |
| `setValue` + 观察 | 1386ms，delta 608 字符 | **1339ms**，delta **822 字符** |
| ZCode 自身窗口 `getAXState` | **实测 72ms**（908 字符） | **~69–75ms**（不变） |

> 数据口径：左列沿用 **2026-12-23 首次补丁对比时记录的「补丁前」基线**（其中 1.45–1.81s、1312ms 等为当时记录值；本次没有切回官方文件重测，严格未打补丁的 Edge 全流程未单独留档）；唯一在改代码前直接实测的原生数据是 ZCode 自身窗口 `getApp` 107ms、`getAXState` 72ms。右列为最终版实测值。数据来自本机 Edge 基准页（367 元素；363 元素配对 A/B），**只算工具层耗时，不含大模型的思考和网络回合**；不同机器、窗口和应用会有差异。

**为什么「点击 + 读界面树」没有变快？** 这条路径的耗时主要花在 Chromium 每次抓完整 UIA 树（约 0.9–1.0s）和 host 保留的 300ms AX settle 上；客户端的增量压缩是在整棵树返回**之后**做的，省的是上下文 token，不是抓取时间。像素路径因为绕开了整树抓取，所以提速明显（1.45–1.81s → 485ms）。要给 AX 树路径提速，需要在 helper 侧做增量/事件驱动的树缓存（见 [`docs/opensource-techniques.md`](docs/opensource-techniques.md) 第 5 节）；改动面大、容易返回过期树导致点错控件，目前没有设为默认，也没有把它包装成已经完成的能力。

换成一句话记速度：

- 纯动作：约 **0.14s**
- 点击 + 像素观察：约 **0.49s**
- 点击 + 读 Chromium 整棵界面树：约 **0.9~1.4s**（主要卡在抓 UIA 树）
- 端到端还要加上模型这一轮的时间；**本项目的目标是把工具层拖累去掉，而不是替代模型**。

### 它是怎么优化的？

ZCode 的 Computer Use 让 AI 能看屏幕、点按钮、填表单。原生实现每一轮都像「重新拍一张全家福，再把整间屋子逐件念一遍」：

- 新开一个 `node_repl` 代码格，上次的控件编号、界面树、绑定关系全忘了，要重新找；
- 点一下按钮，经常把 2 万多字的界面结构从头念一遍；
- 像素观察要先固定等 300ms~1s，再抓一张图；
- 填表单、滚动一下，整棵树又被判成「全变了」，上下文再次被 2 万字刷屏；
- ZCode 或插件一更新，改动还可能被官方文件覆盖。

**ZCode Skydive 就是对这条「看 → 想 → 点 → 再看」流水线做低延迟补丁**：

1. **记得住**：跨代码格记住上次的界面绑定、元素表和上一帧截图指纹；
2. **说得短**：元素数量和顺序没变时只报告「哪几个变了」（22,500 字符 → 约 700 字符）；
3. **拍得快**：点完按钮的同一时间，后台已经在顺手截下一帧；只要像素的任务不用再等整棵 UIA 树；
4. **等得准**：慢界面用 `waitForChange` 等到画面真的变了就立刻返回，不靠拍脑袋的固定等待；
5. **扛得住**：ZCode 更新覆盖、换一台电脑、重启之后，安装脚本 + 自动钩子 + 守护进程会把它补回来。

名字里的「Skydive」取自它「常驻会话状态、动作即观察、像素优先」的思路；**OpenAI Skydive 本身未开源，本项目不是它的源码或复刻，也没有宣称达到它的 178ms 端到端速度**。它也不是新的桌面软件或后台录屏器：**不抢焦点、不改系统设置、不上传屏幕**，只改 ZCode 本机插件和 helper 的几个文件，工具名和调用方式保持原样。

## 快速开始（Windows）

要求：Windows 10 1903+ / Windows 11 x64、已安装 ZCode、Node.js 22+。

```powershell
git clone https://github.com/Zaozaoxizao/zcode-cua-skydive-patch.git
cd zcode-cua-skydive-patch
node install.mjs
node install.mjs --status
# 重启 ZCode 后生效（client 补丁对新代码格立即生效，host/helper 需重启）
```

ZCode 不在默认位置时：`node install.mjs --zcode-root "E:/Apps/ZCode"`。
想恢复官方文件：`node install.mjs --uninstall`。详细说明见下文「跨机器安装」和「用法」。

## 更新迭代记录

### 迭代 1｜2026-12-23：先把「每轮重拍重念」拆掉

- **客户端跨 cell 缓存**：`app_ref`、stateId、元素 value 表、上一棵树和截图基线写到 `%TEMP%/zcode-cua-client-<plugin-host-pid>.json`（15 分钟 TTL），新代码格直接接着用。
- **同索引增量压缩**：元素数量、顺序、每个 index 的 role 不变时，把整树压成 `delta` / `no_change` 摘要；元素增删或 role 重排自动退回整树，避免模型拿错位索引点错控件。
- **`observeAfter` / `pixelOnly`**：动作后可以直接带一次观察；像素模式只抓新图、不刷新 UIA 树；`{emit:false}` 完全静默。
- **Helper 侧省钱**：截图复用最近完整快照，跳过 Chromium 约 0.9–1.0s 的整树 UIA 抓取；忽略元素 `bounds` 噪声，不再把滚动/焦点移动误判成整树全变；动作后异步读回目标元素写回缓存。
- **同步完整性校验**：改写 helper 后同步 `runtime-manifest.json` 里的 SHA-256，否则 ZCode 启动时会认为 helper 被篡改而禁用 Computer Use。
- **Host 跳过无意义等待**：对「只要像素」的观察，跳过 300ms post-action settle 和指纹轮询（需要重启 ZCode 生效）。
- **持久化**：SessionStart 自愈钩子 + 隐藏守护进程 `guard.mjs` + 开机启动项，文件被覆盖后自动补回。

这一版的效果（Edge bench-page 367 元素）：

| 操作 | 首次补丁对比基线 | host 补丁生效后 |
| --- | --- | --- |
| 点击 + 读树 | 1.4–1.5s，full 22.5k 字符 | 1431ms，delta 726 字符 |
| 连续像素观察 | 1.45–1.81s | 554–617ms（此时预取还没上线） |
| 动作后单抓图 | 1312ms | 296ms |
| 纯 click | 134–453ms | 140ms |
| 自愈测试 | — | 7/7 通过 |

### 迭代 2｜2026-12-29：把「动作」和「观察」叠在一起

参考了 Freefall、MiniSkydive、OpenSkydive 等公开的 Skydive 替代/复刻项目，只挑两项性价比最高的落地（技术拆解和选型见 [`docs/opensource-techniques.md`](docs/opensource-techniques.md)）：

- **Helper 动作后帧预取**：最近一次观察是像素模式时，动作发出后延迟 25ms 就在后台为同一窗口截下一帧；下一次像素观察若窗口身份、bounds、动作序号都一致、未消费且 <3s，直接使用这一帧，否则回退现场截图。窗口最小化、bounds 变化、预取异常都会自动跳过或回退。
- **客户端 `waitForChange`**：`observeAfter: { waitForChange: true }` 或 `{ waitForChange: { timeoutMs, pollMs } }`。每张截图算 SHA-1 存入跨 cell 的基线，动作后循环只抓像素：画面变了立刻返回，超时则返回 `pixels: unchanged ...`；中间轮询只发最终一帧，不污染上下文。

实测结果：

- 配对 12 轮 `click + pixelOnly`：中位 **560.5 → 485ms**，均值 567.8 → 489.3ms，中位 **−75.5ms（−13.5%）**，12 轮里 11 轮更快。
- `waitForChange`：快速变化 1 次截图即返回（458–547ms）；400ms 后才变的慢按钮 **8/8** 抓到最终态（固定 `settleMs:80` 对照组仅 2/4）；无变化的 Noop 稳定后返回 `unchanged`；`timeoutMs` / `pollMs` 边界值均正常 clamp。
- 测试：`node test/mock.test.mjs` **16/16**、`node test/pipeline.test.mjs` **12/12**。
- 预取 trace：56 次 start / 55 次 used / 0 error / 0 miss；陈旧预取自动回退现场截图，整树观察后清除像素模式。

这一轮**没有做**：在 helper 里常驻轮询抓帧（实测单帧 205–265ms、约 100ms CPU/帧，性价比不成立）；host 事件驱动重写（像素路径的固定等待已经跳过，收益主要在 AX 树路径，且需要新的原生 UIA 事件源和 host schema 改动，评估后暂不做）。

### 迭代 3｜2026-12-29：原生 WGC 帧流——做出来、测过、默认关闭

用 Rust 写了原生 Windows Graphics Capture 探针 `wgc_probe.exe` 和本地帧服务 `wgc_stream.exe`（源码在 `native/`，预编译版在 `bin/wgc_stream.exe`），helper 只在显式开启实验开关时才使用。

实测（本机 Edge 1920×1020、144Hz）：

- 静态/后台窗口只有 0–4fps；前台动画窗口 140–144fps；
- 无拷贝回调仅占单核 0.3–0.8%；10fps 拷贝约 1.25–1.56%，拷贝 15–18ms/次；全分辨率 PNG 编码 23–34ms；服务 `/frame` 全分辨率 46–74ms、`after_ms+25` + 1280 缩放 105–124ms；工作集 35–57MB。
- 卡住的地方：① 同一窗口同时只能有一个有效 WGC 会话，帧流占着时回退截图会失败；② 后台/被遮挡窗口不下发帧；③ 点击（PostMessage/前台输入）会让持久会话的 `FrameArrived` 停止派发，新建会话仍能收帧，缺原生会话恢复；④ 1.4MB 全分辨率 PNG 经 host 解码/缩放/JPEG 后，`getScreenshot` 反而约 1.2s（原 stateless 约 0.4s）。

**结论：目前没有可靠净收益，默认保持关闭**，稳定走迭代 2 的预取 + `waitForChange` 路径。开启方式：`ZCODE_CUA_WGC_STREAM_ENABLE=1` 或创建 `~/.zcode/cua-skydive/wgc-stream.enable`。后续若继续，需要：原生直出 1280 宽的 JPEG（避免 host 重编码）+ 点击后自动重建 WGC 会话 + 原生 UIA 事件缓存。详见 [`native/README.md`](native/README.md)。

### 迭代 4｜2026-12-29：跨机安装与更新自愈

- 新增 `zcode-paths.mjs`：自动探测 ZCode 安装目录（`--zcode-root` / `ZCODE_ROOT` → `D:/ZCode` → `C:/Program Files/ZCode` → `%LOCALAPPDATA%/Programs/ZCode` 等），不再写死本机路径。
- `guard.mjs` 改用动态路径，并额外监视 `~/.zcode/cua-skydive`；`install.mjs --status` 会显示 ZCode 路径、client/helper/host/hook/guard 以及 wgc 状态。
- 仓库包含预编译的 `bin/wgc_stream.exe`，换电脑不需要装 Rust 工具链即可安装；需要重新编译时见 `native/README.md`。
- 项目托管到 GitHub，源码、测试、基准数据和文档都按可公开的结构整理；当前默认安装就是「迭代 2 的稳定路径 + 迭代 4 的跨机/自愈」。

## 适合谁、不适合谁

**适合：**

- 在 Windows 上用 ZCode 的 Computer Use 操作 Edge/Chromium、桌面软件和原生控件，想少等、省上下文，又不想每次 ZCode 更新后重装补丁的人；
- 愿意接受「本机补丁、跟随 ZCode 内部文件」的维护方式，并希望更新后自动恢复的人。

**不适合 / 需要知道的边界：**

- **不改变模型思考时间**：端到端速度仍主要由大模型回合决定，达不到 OpenAI Skydive 的 178ms。
- **网页内任务优先 Browser Use**（DOM 协议更稳更快）；Computer Use 更适合桌面/原生控件、浏览器外部窗口或必须看像素的场景。
- **持续动画/视频/游戏里追移动目标不适合**：默认整窗 `waitForChange` 在持续动画页面上第一帧就返回 `changed`；v2 的 `roi:true` 可以过滤背景动画，但目标本身持续变化时仍无法判断“动作生效”，移动目标也不适合。
- **遮挡/最小化窗口**的截图像素可能拿不到新帧或拿到旧画面（Chromium 遮挡节流）；最小化窗口的像素截图不可用，元素级动作通常仍可走 AX。
- **WGC 帧流默认关闭**，是实验能力，不建议日常开启。
- 非 ZCode 官方项目，属于本机补丁；**大版本升级后如果插件目录/内部实现变了，可能需要适配新版本**（守护进程会识别未知新版本并跳过，不会强行降级）。
- 使用前建议先看「隐私与副作用」，并确认可以接受再安装。

## 隐私与副作用

- 所有处理都在本机完成：**不联网上传屏幕、不做常驻录屏、不抢焦点、不改系统设置**；使用中的程序不受影响。
- 本地缓存：`%TEMP%/zcode-cua-client-<pid>.json` 会保存窗口/控件文本和状态，15 分钟过期（最多 32 条）；helper 的最近快照缓存保留 10 分钟；开启诊断后 `%TEMP%/zcode-cua-prefetch-trace.jsonl` 会记录本地 trace。
- `install.mjs` 会把 `~/.zcode/cli/config.json` 的 `hooks.enabled` 设为 `true` 并注册 SessionStart 钩子；如果以后你自己加其他配置钩子，它们也会生效。
- 常驻的 `guard.mjs` 是隐藏 Node 进程（堆上限 64MB，工作集约 38MB），用文件监视 + 60 秒一次的 stat 兜底轮询；稳态几乎不占 CPU。
- 退出方式：先 `node install.mjs --uninstall` 还原官方文件并移除钩子、开机项和守护进程，再删除本目录。

## 仓库里有什么

| 路径 | 作用 |
| --- | --- |
| `install.mjs` | 安装 / 自愈 `--ensure` / 状态 `--status` / 重启 helper / 卸载 `--uninstall` |
| `guard.mjs`、`zcode-paths.mjs` | 后台守护与跨机 ZCode 路径探测 |
| `src/computer-use-client.mjs` | 客户端补丁源码（跨 cell 缓存、增量压缩、`observeAfter`、`pixelOnly`、`waitForChange`） |
| `helper-src/windows-helper.js` | Windows helper 补丁源码（快照复用、动作后帧预取、WGC opt-in 接入） |
| `native/` | 原生 WGC 探针与帧流服务（Rust），实验能力，默认关闭 |
| `bin/wgc_stream.exe` | 预编译的 WGC 帧流服务（x64 Windows，仅依赖系统 DLL） |
| `test/` | mock 测试、真实基准页、A/B 数据与探针脚本 |
| `docs/opensource-techniques.md` | 开源 Skydive 替代项目的技术拆解、选型与 WGC 实测记录 |

## 技术细节：改了什么

### 客户端 `computer-use-client.mjs`

目标：`~/.zcode/cli/plugins/cache/zcode-plugins-official/computer-use/0.6.6/scripts/computer-use-client.mjs`

1. **跨 cell 绑定缓存**
   - 每个 `node_repl` cell 都是新 Worker；把解析后的 `app_ref`、stateId/frameId、元素 value 映射、模型最后看过的树写到 `%TEMP%/zcode-cua-client-<plugin-host-pid>.json`（15 分钟 TTL，最多 32 条）。
   - 下一个 cell 的 `getApp()` 命中缓存时 0 次 broker 调用；进程退出或 app-not-running 自动失效重绑。

2. **跨 cell delta / baseline 校验**
   - `treeSeen` 和 `lastSeenStateId` 随缓存持久化，跨 cell 的 `getAXState()` 继续吃 delta / no_change。
   - Helper 基线挪走（`base_state_id` 不匹配）时自动整树重抓一次。

3. **任意应用的同索引增量压缩（本次新增）**
   - Host 在 helper 判定 delta、但模型可见增量校验不通过时会退回渲染整棵文本树（`snapshot_mode` 甚至仍是 delta）。
   - 客户端缓存上一棵精简树；只要元素数量、顺序、每个 index 的 role 不变，就把 20k+ 的整树文本压成几百字符的 `mode=delta` / `mode=no_change` 摘要（label/value/focus/enabled/editable/actions 变化）。
   - 元素增删或 role 重排一律退回整树，避免模型拿错位索引点错控件。
   - 这一步不依赖 host，任何原生/Chromium 应用都生效。

4. **动作后合并观察 `observeAfter`**
   - 所有动作 options 支持 `observeAfter?: boolean | { settleMs?, screenshot?, pixelOnly?, emit?, disableDiffing? }`。
   - `{observeAfter:true}` 动作后 80ms settle 并返回树文本；`{screenshot:true}` 返回 `{state, screenshot}`。
   - 默认不传时行为不变（返回 undefined）。

5. **通用「像素模式」`pixelOnly`（本次新增）**
   - `observeAfter: { pixelOnly: true }`（隐含 screenshot）动作后不刷新 AX 树，直接抓一张新截图，返回 `{state, screenshot}`，state 明确标为 `pixel_only`。
   - 适合坐标/视觉任务；元素索引沿用上一次整树观察，下一次 `getAXState()` 因 `treeSeen=false` 会自动整树重抓。
   - `getScreenshot()` 即使刚做完动作也走 helper 像素快路径（只返回像素，不返回树，不需要为它重抓 UIA）。

6. **`{emit:false}` 真正静默**
   - `projectToHost` 在 `emit:false` 时直接 return，不再输出 structuredContent 元数据污染上下文。

### Windows Helper `windows-helper.js`

目标：`D:\ZCode\resources\tools\cua-helper\dist\windows-helper.js`

7. **截图快路径（复用最近完整 AX 快照）**
   - `capture_app` 按 `pid:window` 缓存最近完整快照（16 条 / 10 分钟）。
   - 客户端 `getScreenshot` / `pixelOnly` 通过 `force_full + include_screenshot` 发「只要像素」信号；helper 复用快照跳过 Chromium 约 0.9–1.0s 的整树 UIA 抓取，只做窗口截图。

8. **忽略元素 bounds 噪声（本次新增）**
   - 元素 bounds 是诊断字段，不进模型树文本；之前滚动/布局位移会把大量元素算成 material change，超过 `DELTA_NODE_RATIO=0.4` 直接退化成 22k 全量树。
   - 现在 diff 不再把 bounds 变化当变更，滚动/焦点移动后可以正常返回几百字符 delta/no_change。

9. **动作后 live 回写 + freshness 标记（本次新增）**
   - Chromium 元素点击走 PostMessage 降级早退分支，之前不会触发后续验证/回写；现在在早退分支和正常分支都会异步读回目标元素并写回最近快照。
   - `setValue` 读回的 `readback.after` 直接写回缓存元素 value。
   - Host 的 post-action settle 用元素/窗口字段做 fingerprint（不含像素内容）；动作后的 screenshot-only 观察树是刻意复用的旧快照，helper 会对一个诊断 bounds 做 1px 来回切换作为 freshness 标记，避免 host 误判“没变化”后白等 1s 轮询再截一次图。
   - 这不影响模型可见树文本；下一次完整捕获会写回真实 bounds。

10. **同步 runtime-manifest.json 的 helper SHA-256（必须）**
    - ZCode 启动时用 `D:\ZCode\resources\tools\cua-helper\runtime-manifest.json` 校验 `windows-helper.js` 的 SHA-256；helper 被改写后若不同步，ZCode 会报 `windows helper recipe could not be resolved` 并在重启后关闭整个 Computer Use。
    - `install.mjs` 写入 helper 补丁后自动重算并更新 manifest 的 `sha256.entry`，原 manifest 备份为 `runtime-manifest.json.orig`；`--uninstall` 一并还原。
    - 只手工替换 helper 文件而不跑 install 会导致下次重启 CUA 不可用；遇此错误先跑 `node install.mjs --status` 确认 `manifest:SHA-256 matches helper`，再重启 ZCode。

### node-repl-host `server.js`（本次新增，需重启 ZCode 生效）

目标：`~/.zcode/cli/plugins/cache/zcode-plugins-official/node-repl-host/0.7.2/dist/mcp/server.js`

11. **像素观察跳过 post-action settle（两处都要改）**
    - `withActionPolicy` 包装器在**每个工具调用进入 handler 前**都有 `await settler.wait(settleKey)`；仅改 `settleObservation` 仍会被这里固定卡 300ms。现在 `get_app_state` 且 `tree_shown_to_model:false && include_screenshot:true` 时跳过这次 wait。
    - `getAppStateTool` 同时给 `ActionSettler.settleObservation` 传 `skipSettle:true`：不再等 300ms deadline、不做看不到像素变化的 fingerprint 轮询，并清掉 deadline，让连续像素动作不互相等待。
    - 普通 AX 观察仍保留 300ms post-action settle 与稳定性检查。
    - 装入后当前运行的 node-repl-host 进程不会热加载；**需重启 ZCode 生效**。

### 12. 动作-观察流水线（2026-12-29，参考 Freefall / MiniSkydive / OpenSkydive 的最优技术）

> 选型拆解见 `docs/opensource-techniques.md`。只落地性价比最高的两项：**动作后预取帧**（helper）与 **waitForChange 事件等待**（client）；不进 helper 的连续帧流（native 单帧 220–420ms、约 100ms CPU/帧、无流式 ABI，性价比不成立）。

- **Helper 动作后预取帧**：最近一次观察是像素模式（`pixelOnly` / `getScreenshot`）时，`markAction`（元素动作）或 `noteMutatingActionTime`（坐标 click/scroll/drag/type/key 等）会立刻为同一 `pid:window` 启动一次后台窗口截图（`PIXEL_PREFETCH_DELAY_MS=25ms`，单飞串行，最多等上一笔预取结束）。
  - 下一次 screenshot-only `capture_app` 若窗口身份、bundle、bounds、动作序号都一致、预取未消费且 <3s，则直接等待/使用这帧；否则回退现场截图。
  - 预取按 `pid:window` 隔离，树+图/纯树观察会解除像素模式并丢弃预取；窗口最小化、bounds 变化、预取抛错都会自动跳过或回退。
  - 测试开关：`%TEMP%/zcode-cua-prefetch-off` 关闭预取（A/B 配对用）；`%TEMP%/zcode-cua-prefetch-trace.on` 打开 `%TEMP%/zcode-cua-prefetch-trace.jsonl` 诊断（`prefetch_start/done/used/miss/error/direct_capture`）。
- **客户端 `observeAfter.waitForChange`**：`true | { timeoutMs?, pollMs?, roi?, stableMs?, pixelThreshold?, minChangedRatio?, roiRadius? }`（隐含 `pixelOnly`，`settleMs` 默认 0）。
  - 每次像素观察的截图字节算 SHA-1，写入跨 cell 的 binding 缓存 `lastScreenshotDigest`；动作后循环做 screenshot-only 观察，与上一次基线比较，**不同就立刻返回**，相同则按 `pollMs` 轮询直到 `timeoutMs`（默认 800ms，clamp 0..5000ms；`pollMs` 60ms，clamp 0..1000ms）。
  - 返回的 `pixel_only` 文本末尾追加 `pixels: changed|unchanged after N ms (K captures)` 或 `pixels: captured (... no previous frame baseline)`；`emit` 只在最终帧发一次（图片 + 文本），中间轮询不污染上下文；`emit:false` 完全静默。
  - 没有历史基线时只抓一帧并标注 `pixels: captured`。
  - **v2 可选 ROI**：`roi: true | "target" | [x,y,w,h] | {x,y,width,height}` 只比较目标元素/坐标附近（坐标默认 64×64，`roiRadius` 可调）的像素，过滤视频、光标和无关背景动画造成的整窗假变化；`stableMs` 在 ROI 不再变化后才返回，过滤短暂闪烁/中间帧。截图 JPEG 或 PNG 都支持。
  - ROI 的像素差分阈值可用 `pixelThreshold`（默认 12）和 `minChangedRatio`（默认 0.002）控制；返回文本带 `receipt: dispatch_status=...` 动作收据。

**A/B 实测（Edge bench-page 363 元素，同会话配对 12 轮，2026-12-29）**

| 场景 | 关闭预取（中位 / 均值） | 开启预取（中位 / 均值） | 收益 |
| --- | --- | --- | --- |
| `click + observeAfter:{pixelOnly:true}` | 560.5 / 567.8 ms | **485 / 489.3 ms** | **中位 −75.5 ms（−13.5%），均值 −78.5 ms；12 轮中 11 轮更快** |
| `click` 后立刻 `getScreenshot()` | 500 / 495.5 ms | 490 / 490.3 ms | 仅 −10 ms（回合间无等待可重叠） |

**`waitForChange` 复杂/极限测试（同一页面）**

| 测试 | 结果 |
| --- | --- |
| Alpha 快速变化 ×8 | 全部 1 capture 返回 `pixels: changed`，458–547 ms（中位 499 ms） |
| Slow 按钮（400ms 后才改 DOM）×4 + 复测 ×4 | 8/8 全部捕获到最终 `slow-done`（1–2 captures，560–927 ms）；对照组固定 `settleMs:80` 仅 2/4 在返回时拿到变化、4/4 后续帧还在变（会漏帧/抓中间态） |
| Noop（无 DOM 变化） | 稳定后 `pixels: unchanged after ~355–433 ms`（1–2 captures），超时不挂死 |
| 边界 `timeoutMs=0` / `-100` / `pollMs=-5` | clamp 生效：只抓 1 capture，`unchanged after ...`；`timeoutMs=999999` 变化时仍 525 ms 提前返回 |
| 连发 8 次 `pixelOnly` | 全部成功，alpha 计数 +8（86→94），单次 440–493 ms |
| 连发 5 次 `waitForChange` | 全部 1 capture `changed`，503–550 ms，alpha 计数 +5（97→102） |
| 陈旧预取（动作后等 3.3s 再 `getScreenshot`） | 预取未消费（trace 无 `prefetch_used`），回退现场截图 308 ms |
| 模式切换（整树观察后再 click+pixelOnly） | 预取被解除不启动，直接截图 558 ms（≈关闭预取基线） |
| 预取诊断（trace 计数） | 56 start / 56 done / 55 used / 0 error / 0 miss；49 帧 changed=true，7 帧 false 均为 Noop/Slow 等待帧 |

**`waitForChange v2` 真实复杂测试（2026-12-31，Edge bench-page）**

| 场景 | 旧整窗等待 | ROI / ROI + stable |
| --- | --- | --- |
| 静态 Alpha（5 轮） | 中位 648ms，5/5 changed | 中位 713ms，5/5 changed（**+65ms 开销**） |
| 动态背景、目标无变化（5 轮） | **5/5 误报 changed** | **5/5 unchanged**（ROI 80×40） |
| 目标 800ms 后变化 + 动态背景（4 轮） | 4/4 只拿到中间帧（灰点），1 capture，中位 691.5ms | **4/4 最终绿点**，3 captures，`stableMs=200`，中位 2005.5ms |
| 红→绿闪烁 650ms（4 轮） | 4/4 返回红中间帧，1 capture，中位 662ms | **4/4 最终绿点**，3 captures，`stableMs=250`，中位 2175.5ms |
| 跨 cell（baseline JPEG + elementBounds） | — | 通过（3 captures，最终绿点） |
| 极慢 2.5s 目标 + `stableMs=200` | — | 1.3s 返回红中间帧（**stableMs 只过滤短闪，不保证任意晚的终态**） |

**中间档（实测）：`roi:true, stableMs:60`**

| 场景 | 结果 |
| --- | --- |
| 目标 800ms 后变化 + 动态背景（3 轮） | 3 captures，最终绿点，中位 **1795ms**（stable 200ms 为 2005.5ms；旧路径 691.5ms 但为中间灰点） |
| 红→绿闪烁 650ms（3 轮） | 3 captures，最终绿点，中位 **1708ms**（stable 250ms 为 2175.5ms；旧路径 662ms 但为红色中间帧） |

> 中间档比 `stableMs=200/250` 少等约 **0.2–0.5s**，仍能拿到短闪的最终帧；代价是比旧路径慢约 1s，而且对任意晚的终态仍不保证。若只需过滤背景动画、目标只更新一次，直接 `roi:true` 不加 `stableMs` 更快。

> 结论：v2 不是静态提速项。ROI 用约 10% 的工具耗时换取动态背景下的正确性；`stableMs` 用更长等待换取最终帧。**默认仍保持旧行为**，只在页面有无关动画/视频或短闪烁时显式启用。真实数据在 `test/waitchange-v2-real-1b.json`、`test/waitchange-v2-real-2b.json`、`test/waitchange-v2-balanced.json`。
>
> 注意：`roi: true` 的自动 ROI 取整个目标元素 bounds，按钮获得焦点/按压也可能被算作区域变化；如果只想盯某个状态点（例如按钮里的圆点），请用显式 `[x,y,w,h]` ROI。动态背景无目标变化的测试使用了显式 ROI，避免把焦点变化误当成目标内容。

测试文件：`node test/mock.test.mjs`（16 项）、`node test/pipeline.test.mjs`（22 项客户端 waitForChange/ROI/stable/JPEG/PNG/跨 cell 基线）、真实基准与 trace 在 `test/bench-*.json` 与 `test/waitchange-v2-real-*.json`。

## 实测（Edge bench-page，367 元素，2026-12-23）

> 左列是**首次补丁对比基线**（2026-12-23 首次补丁对比时记录的「补丁前」数据；口径见开头说明）。

| 操作 | 首次补丁对比基线 | 最终（host 补丁已生效） |
| --- | --- | --- |
| 稳态 `getAXState()` | 1.1s / no_change 474 字符 | 893–971ms / no_change 466 字符 |
| 点击 Alpha + `observeAfter` | 1.4–1.5s，返回 **full 22.5k 字符** | 1431ms，返回 **delta 726 字符**（保留 300ms AX settle） |
| 连续 Alpha `observeAfter:{pixelOnly:true}` | 1.45–1.81s（旧版还含 1s settle 轮询） | **617 / 554ms**，state 291 字符 + 70KB PNG |
| 纯 `click`（无观察） | 134–453ms | **140ms** |
| 动作后 `getScreenshot()` | 1312ms | **296ms**（空闲 321ms，已无 300ms 等待） |
| `setValue(Name)` + `observeAfter` | 1386ms，delta 608 字符 | **1339ms，delta 822 字符** |
| 元素滚动 + `observeAfter` | 1359ms，返回 **full 22.5k 字符** | **1348ms，delta 763 字符** |
| 原生 ZCode 窗口 `getAXState` | ~69–75ms | 不变 |

说明：两处 host wait（`withActionPolicy` 入口 `settler.wait` 与 `settleObservation`）都生效后，动作后截图 296ms 基本等于一次空闲窗口截图 321ms；像素闭环 0.55–0.62s（其中动作 ~140ms + 截图 ~320ms + 首次波动）。

对比 Skydive 的 178ms（看到方块→点击）：纯动作下发 140ms 已在同量级；像素闭环约 0.55–0.62s；普通 AX 闭环仍受「完整 UIA 树抓取 ~0.9–1s + 300ms AX settle」限制。Skydive 是常驻 WebRTC 视频流 + 多模态流式模型，不经过 UIA 树抓取和工具回合；ZCode 侧无法靠本补丁消除模型回合开销，原生窗口 AX 闭环约 200–300ms 已接近。

## 持久化 / 防重置（本次新增）

ZCode 或插件更新、缓存重建、配置重置等情况下，补丁不会悄悄退回原版：

1. **SessionStart 自愈钩子**：`install.mjs` 在 `~/.zcode/cli/config.json` 写入
   `hooks.enabled: true` 和 `SessionStart`（matcher `.*`）的 `process` 钩子，执行
   `node install.mjs --ensure`。每次新建/恢复/清空/压缩会话都会静默检查并补回
   client、helper、manifest、host 与文档注记；`--ensure` 无输出、退出码 0，不污染会话。
2. **后台守护进程**：`guard.mjs` 以隐藏方式常驻（单实例锁
   `%TEMP%/zcode-cua-skydive-guard.lock`，`--max-old-space-size=64` 限制堆内存），
   `fs.watch` 监听 computer-use 缓存、node-repl-host 缓存、helper 目录和
   `~/.zcode/cli/config.json`，发现被覆盖后约 150–500ms 内运行 `--ensure`；
   兜底轮询改为 **60 秒一次且只做 stat 签名比较**，只有文件确实变化时才启动
   `--ensure` 子进程，稳态下不产生 node 子进程、几乎不占 CPU。
   helper 文件被改动时自动重启 helper。
3. **开机自启**：在 `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\`
   写入 `zcode-cua-skydive-guard.vbs`，登录后隐藏启动守护进程；`install.mjs` 通过
   WMI（`start-guard.ps1`）启动守护进程，避免它跟随调用方 shell 的 job object 一起退出。
4. **动态版本发现**：`install.mjs` 先读 `marketplaces/zcode-plugins-official/marketplace.json`
   的 `cachePath`（ZCode 实际加载的目录），缺失时再选版本号最高的完整缓存目录；
   `computer-use` 与 `node-repl-host` 均适用。升级到新版本后重跑 `node install.mjs` 即可，
   不再写死 0.6.6/0.7.2。
5. **兼容保护**：如果缓存里的 client/helper 既不是补丁版、也不是已知原版/0.6.6 目录，
   说明 ZCode 升级到了新构建；`--ensure` 不会用旧补丁覆盖它（避免降级），
   `--status` 会标成 `UNKNOWN/NEWER build`，需先适配补丁源码。
6. 备份：`backup/zcode-cli-config.before-skydive-hook.json` 是写入钩子前的原配置；
   `node install.mjs --uninstall` 会停止守护进程、删除启动项、移除钩子并还原四类目标文件。

## 跨机器安装（任意一台 Windows 电脑）

要求：Windows 10 1903+ / Windows 11 x64、已安装 ZCode、Node.js 22+（`node` 在 PATH 中）。
ZCode 路径自动探测顺序：`--zcode-root <dir>` / `ZCODE_ROOT` 环境变量 → `D:/ZCode` → `C:/Program Files/ZCode` → `C:/Program Files (x86)/ZCode` → `%LOCALAPPDATA%/Programs/ZCode` → `%LOCALAPPDATA%/ZCode` → `~/ZCode`。判定条件是目录下存在 `resources/app.asar`（见 `zcode-paths.mjs`）。

```powershell
git clone <repo-url> zcode-cua-skydive-patch
cd zcode-cua-skydive-patch
node install.mjs                 # 安装 client/helper/host/文档/hook/guard/开机项/可选 wgc_stream
# 如果不是默认盘符： node install.mjs --zcode-root "E:/Apps/ZCode"
node install.mjs --status
# 重启 ZCode 后生效（client 补丁对新 node_repl cell 立即生效，host/helper 需重启）
```

更新自愈（避免 ZCode 更新/重装后失效）：
- `SessionStart` hook + 开机 `Startup\zcode-cua-skydive-guard.vbs` + 后台 `guard.mjs` 监视 `~/.zcode`、插件缓存和 ZCode 的 `tools/cua-helper` 目录；文件被覆盖/删除时自动跑 `install.mjs --ensure` 恢复 client、helper、manifest SHA-256、host、wgc_stream 二进制、hook。
- ZCode 升级到**新的插件版本目录**时，兼容保护会识别为 `UNKNOWN/NEWER build` 并跳过覆盖，避免把旧版强行降级；此时先按新版调整 `src/computer-use-client.mjs` / `helper-src/windows-helper.js` 后重新 `node install.mjs`（`--status` 会显示需适配）。
- `node install.mjs --uninstall` 还原并移除 hook/guard/开机项/wgc_stream。

## WGC 帧流实验（原生 `wgc_stream.exe`，已实现，默认 opt-in 关闭）

`native/wgc-stream` + `native/wgc-probe` 是可选的 Windows Graphics Capture 常驻帧服务与测量探针，由 `install.mjs` 安装到 `~/.zcode/cua-skydive/wgc_stream.exe`；helper 只有在设置 `ZCODE_CUA_WGC_STREAM_ENABLE=1` 或创建 `~/.zcode/cua-skydive/wgc-stream.enable` 时才会尝试使用，其余情况稳定走已验证的「动作后预取帧 + waitForChange」路径。

本机实测（Edge 1920×1020、144Hz）：
- 帧服务：静态/后台窗口 WGC 只给 0–4fps；前台动画窗口 140–144fps；无拷贝回调仅占单核 0.3–0.8%，10fps 拷贝约 1.25–1.56%；拷贝 15–18ms/次；全分辨率 PNG 编码 23–34ms；原生服务 `/frame` 46–74ms（全分辨率）/105–124ms（after_ms+25、1280 缩放）；工作集 35–57MB。
- 集成实测发现：① 同一窗口同时只能有一个生效的 WGC 会话（帧流占用时 stateless 截图会失败，回退前需先 `/stop`）；② 后台/被遮挡窗口不下发帧，服务快速返回 `409 no_frames` 回退；③ 输入动作（PostMessage/前台点击）会让持久会话的 `FrameArrived` 停止派发，而重新建会话仍能收到帧，缺少原生会话恢复前动作后帧流不可靠；④ 全分辨率 PNG 1.4MB 经 host sharp 解码/缩放/JPEG 后 `getScreenshot` 反而 ~1.2s（原 stateless ~0.4s）。
- 结论：**默认不启用**该实验路径；默认路径保持在 485ms 中位（见上方 A/B 表）。启用/探针用法见 `native/README.md`。

## 用法

```bash
node install.mjs                  # 应用 client + helper + manifest + host + 钩子 + 守护进程 + wgc_stream
node install.mjs --ensure         # 静默自愈（钩子与守护进程调用，不输出）
node install.mjs --restart-helper # 重启 Windows CUA helper（加载 helper 补丁）
node install.mjs --status         # 查看状态（含 zcode 路径 / hook / guard / wgc）
node install.mjs --uninstall      # 还原四类文件，移除钩子、启动项、wgc_stream 与文档注记
node install.mjs --zcode-root D:/ZCode   # 显式指定 ZCode 安装目录（跨盘符/自定义路径）
node test/mock.test.mjs           # mock 桥接测试（16 项）
node test/pipeline.test.mjs       # waitForChange/ROI/stable/JPEG/PNG mock 测试（22 项）
node test/persistence.test.mjs    # 篡改各目标文件并验证守护进程自动恢复（7 项）
```

- 客户端补丁：新 `node_repl` cell 每次重新 import，**不需要重启 ZCode**。
- Helper 补丁：必须重启 helper 进程；`--restart-helper` 后下一次 CUA 调用由 runtime host 自动拉起（第一个调用可能报 response lost，重试即可）。
- Host 补丁：**需要重启 ZCode** 才加载；不重启不影响已有功能。
- ZCode 升级或插件更新覆盖缓存目录/helper/manifest 时，正常情况下 SessionStart 钩子或守护进程会自动修复；如两者都不可用，手工 `node install.mjs` + `node install.mjs --restart-helper`（host 需再重启 ZCode）；install 会自动把新 helper 的 SHA-256 写回 `runtime-manifest.json`，否则重启后 Computer Use 会被 ZCode 的完整性校验禁用。
- 覆盖路径可用环境变量：`ZCODE_CUA_PLUGIN_ROOT`、`ZCODE_CUA_HELPER_PATH`、`ZCODE_CUA_MANIFEST_PATH`、`ZCODE_NODE_REPL_HOST_PATH`、`ZCODE_CLI_CONFIG_PATH`。
- 备份：client `computer-use-client.mjs.orig`、helper `helper-orig/windows-helper.js.orig` 与 `.installed-orig`、manifest `runtime-manifest.json.orig`、host `server.js.orig`（同目录 `.orig`）；项目整包备份在 `backup/`。
- 使用建议：
  - 视觉/坐标任务优先 `observeAfter: { screenshot: true, pixelOnly: true }`，或动作后直接 `getScreenshot()`；
  - 页面有视频/无关动画时，用 `waitForChange: { roi: true, timeoutMs: 1000 }` 只等目标区域；有短暂闪烁时再加 `stableMs: 60–100`（折中档）；需要更强最终态保证再用 200–250ms；
  - `stableMs` 只保证“短时间稳定”，不保证任意晚的最终态；极慢界面请按预期延迟设置更大的窗口，或改用元素/AX 验证；
  - 需要元素索引时用普通 `observeAfter: true` / `getAXState()`，现在同样返回紧凑 delta；
  - 网页内任务仍应优先 Browser Use（DOM 协议），桌面/原生控件才走 Computer Use。

## 开源协议与声明

- 本项目原创的安装器、补丁脚本、Rust 源码、测试与文档采用 [MIT License](LICENSE)。
- ZCode 官方文件的修改副本（`src/computer-use-client.mjs`、`helper-src/windows-helper.js`）版权归原权利人所有，**不在本项目 MIT 授权范围内**；本项目为非官方二次开发，完整说明见 [NOTICE.md](NOTICE.md)。
