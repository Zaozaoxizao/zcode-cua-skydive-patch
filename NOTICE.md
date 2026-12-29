# NOTICE / 版权与免责声明

## 1. 项目性质

**ZCode Skydive（`zcode-cua-skydive-patch`）是一个非官方的个人二次开发项目**，由 GitHub 用户 `Zaozaoxizao` 发起，用于研究和分享对 ZCode 内置 Computer Use 的低延迟优化思路与补丁实现。

- 本项目**不是 ZCode 官方项目**，与 ZCode 及其开发/运营方没有任何隶属、赞助、授权或背书关系。
- 本项目与 OpenAI、ChatGPT 也没有任何隶属、赞助、授权或背书关系。
- 项目名中的「Skydive」仅用于说明设计理念上的参考（常驻状态、动作即观察、像素优先）。OpenAI Skydive 本身未开源；本仓库**不包含** OpenAI Skydive 的源码、模型、素材或内部实现。

## 2. 许可证适用范围

### 2.1 本项目原创部分

由 `Zaozaoxizao` 原创的安装/补丁脚本、Rust 源码、测试脚本、基准数据和文档采用 **MIT License**，详见 [LICENSE](LICENSE)。主要包括：

- `install.mjs`、`guard.mjs`、`zcode-paths.mjs`、`start-guard.ps1`、`helper-kill.ps1`
- `native/` 下的 Rust 源码（`wgc-stream`、`wgc-probe`）及构建说明
- `test/` 下由本项目编写的测试页、测试脚本、基准数据与探针脚本
- `README.md`、`NOTICE.md`、`docs/` 等项目文档

### 2.2 ZCode 官方文件及第三方衍生内容

以下文件**不是本项目的原创作品**，而是 ZCode 官方插件/helper 文件的修改版本，**不属于本项目 MIT 许可的授权范围**：

- `src/computer-use-client.mjs`：基于 ZCode 内置 `computer-use` 0.6.6 的 `scripts/computer-use-client.mjs` 修改
- `helper-src/windows-helper.js`：基于 ZCode 内置 Windows CUA helper 的 `dist/windows-helper.js` 修改（其中还包含 ZCode 原始打包时附带的第三方代码）

这些文件的原始版权归 ZCode 及其各自权利人所有。本仓库提供它们仅用于**补丁分发、互操作和技术研究参考**，不声明对其拥有版权，也不以 MIT 或其他许可对其再授权。使用、修改或再分发前，请自行确认你拥有合法的 ZCode 许可，并遵守 ZCode 的用户协议、许可条款及适用法律。

本仓库不包含 ZCode 的安装包、可执行程序主体或破解/绕过授权的内容；补丁只作用于用户本机已安装的 ZCode 文件。**如果你是需要移除相关内容的权利人，请通过 GitHub 仓库 Issue 联系，我会尽快处理。**

### 2.3 编译产物与其他名称

- `bin/wgc_stream.exe` 由本仓库 `native/wgc-stream` 的原创源码编译生成；其 Rust 依赖 crate 仍遵循各自许可证（见 `Cargo.toml` / `Cargo.lock`）。
- `ZCode`、`OpenAI`、`ChatGPT`、`Skydive` 等名称和商标归各自权利人所有，本仓库对这些名称的使用仅用于说明兼容对象和设计参考，不代表任何授权或关联。

## 3. 免责声明

本项目按 **「现状」（AS IS）** 提供，不附带任何明示或暗示的担保，包括但不限于适销性、特定用途适用性、不侵权、无错误或连续运行。

补丁会修改本机 ZCode 安装目录及插件缓存中的文件，并可能调用系统 UI 自动化、截图和输入模拟能力。使用者应自行备份并承担全部使用风险；作者不对以下情况承担任何责任：

- 因使用、无法使用或误用本项目造成的数据丢失、程序异常、系统问题、业务中断或任何直接/间接损失；
- 使用者违反当地法律法规、软件许可或第三方用户协议的行为；
- 第三方基于 ZCode 官方代码、商标或其他权利提出的主张。

本项目不保证与任何特定 ZCode 版本的兼容性；如 ZCode 更新导致补丁失效或需要适配，请自行评估并遵守相关软件条款。
