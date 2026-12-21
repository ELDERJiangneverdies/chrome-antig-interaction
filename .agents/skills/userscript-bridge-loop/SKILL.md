---
name: userscript-bridge-loop
description: >-
  驱动本项目的通用浏览器交互与网页脚本本地桥接闭环（支持非沙箱直接操作浏览器、油猴脚本沙箱闭环、Playwright / Puppeteer / CDP 等网页自动化脚本生成与校验）。
  每当用户要求“直接操作浏览器”、“写 Playwright/Puppeteer/网页脚本”、“执行油猴闭环”、“执行”、“按 latest_spec 处理”、“启动 bridge”、
  “现场测试/修改/打包油猴脚本（.user.js）”、“检查 127.0.0.1:4317 桥接连接”或排查沙箱/直接执行问题时，
  必须激活此技能并按对应 taskMode 规范执行。
---

# 通用浏览器交互与网页脚本本地桥接工具

本项目通过零依赖本地服务 `bridge.mjs`（监听 `127.0.0.1:4317`）、独立对话窗口 `/console` 与浏览器常驻桥接脚本 `harness.user.js`，把 **真实 Chrome 网页要素采集 / 指令下发** 与 **Antigravity 执行端** 连通，支持三大核心通路：
1. **非沙箱直接操作浏览器（`direct`）**：直接用 `chrome-devtools-mcp` / 内置 `browser` 子代理操作真实浏览器，或在当前已登录页面下发轻量 `mode: "exec"` 即时动作（无沙箱清理、无需 `.user.js` 打包）。
2. **油猴脚本沙箱闭环（`userscript`）**：完整保留受控沙箱（Trusted Types 穿透、`__agRegisterCleanup` 热清理、`verifyCode` 断言、3 轮熔断、`build-dist` 打包 `.user.js` 与 `/install/<slug>.user.js` 一键安装）。
3. **Playwright 与其他网页脚本（`script`）**：基于采集到的 URL、多选 `targets[]`、HTML 摘要与计算样式（必要时先发 `mode: "probe"` 探针补采 DOM），生成 Python Playwright（本机已预装 Python `playwright` 与 Chromium）、Node Playwright、Puppeteer、CDP、Console 片段或 Bookmarklet 脚本并落盘到 `dist/`，完成语法/冒烟校验，可在状态页 `/files/<name>` 查看。

> 默认任务模式为 `auto`（通用自动路由）：AI 应根据 `userGoal` 自主选择最合适的通路，**严禁把非沙箱浏览器操作或 Playwright 脚本强行当成油猴脚本处理**。

---

## 标准执行流程

### 1. 确保本地 Bridge 服务在线
在 PowerShell 中检测 `127.0.0.1:4317` 是否监听：
```powershell
Get-NetTCPConnection -LocalPort 4317 -State Listen -ErrorAction SilentlyContinue
```
若未运行，优先使用独立后台方式启动（若当前环境会回收子进程，则改为 `IsDaemon: true` 运行 `node bridge.mjs serve`）：
```powershell
node bridge.mjs start
```
查看状态或停止后台服务：
```powershell
node bridge.mjs status
node bridge.mjs stop
```
启动后可访问：
- 状态页与脚本列表：`http://127.0.0.1:4317`
- 常驻桥接脚本一键安装/更新：`http://127.0.0.1:4317/install/harness.user.js`（自动注入本地 `X-Bridge-Token`）
- 独立指令与对话窗口：`http://127.0.0.1:4317/console`（无需在网页预先采集，也可直接输入指令与 URL 启动会话）

### 2. 读取最新采集规格与任务模式
执行命令或直接读取 `workspace/latest_spec.json`：
```powershell
node bridge.mjs spec
```
重点核对字段：
- `sessionId`：同会话多轮演进标识
- `taskMode`（及最新 `turns[].taskMode`）：`auto` | `direct` | `userscript` | `script`
- `url` 与 `matchPattern`：目标站点范围
- `runAt`：`document-idle` / `document-end` / `document-start`（仅油猴脚本生效）
- `turns[]`：完整历史需求、主目标选择器 `targetSelector`、多选目标列表 `targets[]`（含各自 `selector` / `outerHTMLSnippet` / `composedPath` / `computedStyles`）、`devtoolsAiSummary` 与 `source`（网页拾取 `harness-picker` 或独立窗口直发 `console-direct`）

若需在当前网页精准拾取目标元素再提交，引导用户按 `Alt+Shift+S` 打开面板并选择「任务模式」后点击「拾取元素」（拾取时自动隐藏面板，支持 `Shift + 滚轮` 或 `↑↓←→` 切父/子/兄弟、左键多选、`Enter` 完成）。

---

## 按模式分流执行规范

### 模式 A：非沙箱直接操作浏览器（`taskMode: "direct"` 或 `auto` 判定为直接操作）
适用场景：一次性网页操作、跨页浏览、批量点击/填表、信息提取与验证，**不需要生成永久 `.user.js`**。

1. **跨页/完整交互优先通路**：直接使用本机 `chrome-devtools-mcp` 或内置 `browser` 子代理打开/控制浏览器执行操作。
2. **复用当前已登录页面即时动作（轻量 `mode: "exec"`）**：
   若需要直接作用在用户当前已经打开并登录好的 Chrome 页面，可向 `workspace/candidate.json` 写入 `mode: "exec"` 执行包并运行 `node bridge.mjs submit --wait 20000`：
   ```json
   {
     "sessionId": "<与 spec.sessionId 一致>",
     "round": 1,
     "mode": "exec",
     "matchPattern": "<与 spec.matchPattern 一致>",
     "timeoutMs": 3000,
     "scriptCode": "/* 直接执行的页面操作，可 return 结果摘要 */",
     "verifyCode": "/* 可选：如需等待异步状态确认再填 */"
   }
   ```
   - `mode: "exec"` 不会触发油猴沙箱的旧节点清理或页面重载；`verifyCode` 可选；不填 `verifyCode` 时 `scriptCode` 的返回值会通过 `probeOutput` 回传，无运行期异常与 `console.error` 即视为成功。
   - **禁止**在 `direct` 模式下执行 `build-dist` 打包 `.user.js`。
3. **安全护栏**：遇到登录鉴权、验证码/反爬校验、支付或不可逆操作时立即暂停并向用户汇报，严禁绕过。

---

### 模式 B：油猴脚本沙箱闭环（`taskMode: "userscript"` 或 `auto` 判定为油猴脚本）
适用场景：明确需要编写、调试并永久安装 Tampermonkey / Violentmonkey 油猴脚本（`.user.js`）。

1. **编写候选执行包写入 `workspace/candidate.json`**（**不要手填 `candidateId`**）：
   ```json
   {
     "sessionId": "<与 spec.sessionId 一致>",
     "round": 1,
     "mode": "run",
     "matchPattern": "<与 spec.matchPattern 一致>",
     "runAt": "document-idle",
     "cleanupMode": "hook",
     "grants": ["GM_addStyle"],
     "timeoutMs": 3000,
     "scriptCode": "/* 业务脚本 */",
     "verifyCode": "/* 异步断言：返回 { passed: boolean, evidence: string } */"
   }
   ```
   然后提交并阻塞等待浏览器油猴沙箱回传结果：
   ```powershell
   node bridge.mjs submit --wait 20000
   ```
2. **油猴沙箱强约束（实战防坑）**：
   - **严格兼容 Trusted Types 站点**（YouTube / Google / GitHub 等）：严禁使用 `.innerHTML` / `.outerHTML` 赋值、字符串拼接注入脚本或 `new Function`，DOM 创建一律用 `document.createElement` + `textContent`，样式注入一律用 `GM_addStyle`。
   - **多轮热重跑无残留**：新增 DOM 节点必须设置 `el.setAttribute('data-ag-task', AG_SESSION_ID)`；事件监听、定时器、`MutationObserver` 必须通过 `__agRegisterCleanup(() => { ... })` 注册清理逻辑。
   - **强制有效断言**：`mode: "run"` 时 `verifyCode` 必填且必须检验真实的 DOM 状态或行为证据。
   - **定向探针与 3 轮熔断**：结构不明先发一次只读 `"mode": "probe"`（限长 ≤ 1500 字符）；服务端强制 `maxRounds = 3` 熔断，第 3 轮仍未通过必须停机输出差异报告交人工介入。
3. **验收通过后转正打包**：
   核对 `workspace/latest_result.json` 中 `passed === true`、`runtimeExceptions` 与 `consoleErrors` 均为空后执行：
   ```powershell
   node bridge.mjs build-dist --slug <英文短名> --name "<脚本中文名称>"
   ```
   将 `http://127.0.0.1:4317/install/<slug>.user.js` 发给用户即可一键永久安装。

---

### 模式 C：Playwright 与其他网页脚本（`taskMode: "script"` 或 `auto` 判定为独立脚本）
适用场景：编写 Playwright（Python / Node.js）、Puppeteer、CDP、浏览器 Console 片段、Bookmarklet 等非油猴脚本。

1. **按需探查当前页 DOM**：若已采集的 `targets[]` / `outerHTMLSnippet` 信息不足，可先向 `workspace/candidate.json` 下发一次只读 `mode: "probe"` 探针并 `submit --wait 20000` 摸清结构，绝不直接猜选择器。
2. **编写并落盘脚本**：
   - 本机默认已预装 Python `playwright`（`python -c "import playwright"`）及 Chromium；用户未指定框架时优先生成 Python Playwright 脚本，若指定 Node Playwright / Puppeteer / CDP / Console / JS 则按要求生成。
   - 将正式脚本写入 `dist/<英文短名>.<扩展名>`（如 `dist/order_export.py`、`dist/scrape_list.mjs`，或用户指定路径），**不要**调用 `build-dist` 打包 `.user.js`。
3. **本地校验**：落盘后必须至少执行一次语法校验（如 `python -m py_compile dist/<name>.py` 或 `node --check dist/<name>.mjs`）或无害冒烟验证，确认可运行后再汇报文件路径、运行命令与结果；生成后可在首页 `http://127.0.0.1:4317` 或 `http://127.0.0.1:4317/files/<name>` 查看原文。

---

## 常见异常排查
- **`submit --wait` 超时（HTTP 408）**：
  1. 确认目标网页标签页仍处于打开状态，且其 URL 匹配 `candidate.matchPattern`；
  2. 让用户在网页按 `Alt+Shift+S` 查看面板左上角版本号，若落后于本地 `harness.user.js` 的 `@version`，通过 `http://127.0.0.1:4317/install/harness.user.js` 更新并刷新目标页面；
  3. 确认面板底部状态栏无 403 鉴权报错，且 Tampermonkey 已对 `127.0.0.1` 点选「总是允许」。
- **用户直访 http://127.0.0.1:4317**：返回友好状态页、`dist/*.user.js` 安装列表与 `dist/` 通用网页脚本列表（`/files/<name>`）；仅 `/api/*` 需要 `X-Bridge-Token` 请求头。

## 常用 CLI 速查
| 命令 | 作用 |
| :--- | :--- |
| `node bridge.mjs start` | 启动独立后台常驻中转服务（默认 `127.0.0.1:4317`，支持 `stop` / `status`） |
| `node bridge.mjs serve` | 在当前前台启动本地中转服务（默认 `127.0.0.1:4317` 并启用 L3 自动唤醒；可选 `--no-auto-run` / `--agy-model`） |
| `node bridge.mjs self-test` | 运行内置协议、通用多模式路由、`/console`、`/files` 与安全护栏断言自检 |
| `node bridge.mjs spec` | 读取最新 `workspace/latest_spec.json` |
| `node bridge.mjs wait-spec --timeout 20000` | 阻塞等待下一次新提交或追问规格 |
| `node bridge.mjs submit --wait 20000` | 提交 `workspace/candidate.json`（`probe`/`exec`/`run`）并阻塞等待结果回传 |
| `node bridge.mjs wait-result --timeout 20000` | 单独阻塞等待下一条结果回传 |
| `node bridge.mjs build-dist --slug <slug> --name "<名称>"` | 仅油猴模式：将通过验收的候选脚本打包到 `dist/<slug>.user.js` |
| `node bridge.mjs token` | 查看当前持久化 `X-Bridge-Token` |
