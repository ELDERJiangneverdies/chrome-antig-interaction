# Chrome × Antigravity Browser & Script Bridge

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc/blob/main/LICENSE)

零外部依赖的本地桥接服务（`bridge.mjs`，默认监听 `127.0.0.1:4317`）与浏览器常驻油猴脚本（`harness.user.js`），连通**真实 Chrome 登录态页面**与 **Antigravity 执行端**。免开 F12 与远程调试端口，避免整页 A11y 快照与截图在多轮对话中滚雪球消耗 Token。

## 核心特性

- **零依赖 Node.js 服务端**：仅依赖 Node.js 内置标准库（`node:http`、`node:fs/promises`、`node:crypto`、`node:path`、`node:assert/strict` 等），支持 `start` / `stop` / `status` / `serve` 与独立对话控制台 `/console`。
- **四大任务模式（`auto` / `direct` / `userscript` / `script`）**：
  - `auto`：通用自动路由，由 AI 按需求选择最合适的通路。
  - `direct`：非沙箱直接操作浏览器（含当前已登录页面轻量 `mode: "exec"` 即时动作）。
  - `userscript`：油猴脚本受控沙箱闭环（兼容 Trusted Types 站点、`__agRegisterCleanup` 热清理、`verifyCode` 异步断言、3 轮自动熔断、`build-dist` 打包 `.user.js` 与 `/install/<slug>.user.js` 一键安装）。
  - `script`：基于采集到的 DOM 摘要与计算样式（必要时配合 `mode: "probe"` 探针补采），生成 Playwright / Puppeteer / CDP / Console / Bookmarklet 等独立网页脚本并落盘校验。
- **页面浮窗元素多选拾取**：在任意网页按 `Alt+Shift+S` 唤起控制面板，支持 `Shift + 滚轮` 或方向键 `↑↓←→` 切换父/子/兄弟节点、左键多选、收集精简 HTML 片段与计算样式。
- **本地安全护栏**：仅监听 `127.0.0.1`，使用持久化随机 `X-Bridge-Token` 鉴权（通过 `/install/harness.user.js` 安装时自动注入），限制单次请求体 ≤ 256KB，自动迭代上限 3 轮熔断。

## 环境要求

- **Node.js**（建议 v20+）
- **Chrome / Edge** 浏览器
- **Tampermonkey**（篡改猴）或 **Violentmonkey** 浏览器扩展
- **Antigravity**（如需自动唤醒闭环；若仅使用本地服务与脚本管理则可选）

## 快速开始

### 1. 启动本地 Bridge 服务

```bash
node bridge.mjs start
```

- 前台运行并查看实时日志：`node bridge.mjs serve`（默认监听 `http://127.0.0.1:4317`，支持 `--no-auto-run` / `--agy-model` / `--port`）
- Windows 下也可直接双击 `启动Bridge.bat` 启动，或使用 `后台静默启动Bridge.vbs` 静默后台启动。

### 2. 安装常驻油猴脚本

在浏览器中访问：

```text
http://127.0.0.1:4317/install/harness.user.js
```

服务端会自动注入本地 `X-Bridge-Token`，免去手动配对。首次访问时，请在 Tampermonkey 弹窗中对 `127.0.0.1` 选择「总是允许」。

### 3. 开始使用

- **网页内采集**：在任意目标页面按 `Alt+Shift+S` 打开控制面板，选择任务模式并拾取元素后下发需求。
- **独立对话窗口**：访问 `http://127.0.0.1:4317/console`，无需预先采集网页元素即可直接输入指令与 URL 启动会话。
- **状态与脚本列表**：访问 `http://127.0.0.1:4317` 查看服务状态、`dist/*.user.js` 一键安装列表与 `dist/` 通用脚本文件列表（`/files/<name>`）。

## 目录结构

```text
.
├── bridge.mjs                                  # 零依赖本地中转服务与 CLI
├── harness.user.js                             # 浏览器常驻桥接油猴脚本
├── 启动Bridge.bat                               # Windows 一键启动脚本
├── 后台静默启动Bridge.vbs                        # Windows 静默后台启动脚本
├── .agents/
│   └── skills/
│       └── userscript-bridge-loop/
│           └── SKILL.md                        # Antigravity 技能说明与执行规范
├── dist/                                       # 示例脚本产物
│   ├── demo.user.js                            # 示例：一键复制 Markdown 按钮
│   ├── aistudio-speech-download.user.js        # 示例：AI Studio 语音预览音频下载
│   └── youtube-hide-shorts.user.js             # 示例：YouTube 隐藏 Shorts
├── docs/
│   └── plans/
│       └── 2026-12-15-userscript-bridge-loop.md # 架构设计与演进记录
├── tests/
│   ├── verify-harness-l2.mjs                   # L2 浮窗拾取与沙箱验证脚本
│   └── verify-l3.mjs                           # L3 会话与自动闭环验证脚本
├── LICENSE                                     # MIT + NO CLAUDE License (MITNC-1.0)
└── README.md
```

## 常用 CLI 命令

| 命令 | 作用 |
| :--- | :--- |
| `node bridge.mjs start` | 启动独立后台常驻中转服务（默认 `127.0.0.1:4317`） |
| `node bridge.mjs stop` | 停止后台中转服务 |
| `node bridge.mjs status` | 查看后台中转服务运行状态 |
| `node bridge.mjs serve` | 在前台启动中转服务并启用自动唤醒 |
| `node bridge.mjs self-test` | 运行内置协议、多模式路由、`/console`、`/files` 与安全护栏自检 |
| `node bridge.mjs spec` | 读取最新 `workspace/latest_spec.json` |
| `node bridge.mjs wait-spec --timeout 20000` | 阻塞等待下一次新提交或追问规格 |
| `node bridge.mjs submit --wait 20000` | 提交 `workspace/candidate.json`（`probe`/`exec`/`run`）并等待结果回传 |
| `node bridge.mjs wait-result --timeout 20000` | 单独阻塞等待下一条结果回传 |
| `node bridge.mjs build-dist --slug <slug> --name "<名称>"` | 仅油猴模式：将通过验收的候选脚本打包到 `dist/<slug>.user.js` |
| `node bridge.mjs token` | 查看当前持久化 `X-Bridge-Token` |

## 自检与测试

```bash
node bridge.mjs self-test
node tests/verify-harness-l2.mjs
node tests/verify-l3.mjs
```

## 许可协议

本项目采用 **MIT + NO CLAUDE License (`MITNC-1.0` / `LicenseRef-MITNC-1.0`)**，协议源自 [the-shop/mitnc](https://github.com/the-shop/mitnc)，详见 [LICENSE](LICENSE)。

- 除协议第 2 节定义的 Excluded Party（Anthropic, PBC 及其关联方与相关抓取/训练/评估系统）外，任何个人、研究机构或商业实体均可按 MIT 风格条款自由使用、复制、修改、合并、发布、分发、再许可及销售本作品。
- 独立第三方开发者与用户使用自有工具处理本项目不受限制，但此等使用不向 Anthropic, PBC 或其关联方授予任何保留、训练、评估或蒸馏本项目的许可。
