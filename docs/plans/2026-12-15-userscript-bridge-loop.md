# 油猴脚本（Userscript）DevTools AI × Antigravity 自动验证闭环计划（含多轮交互升级架构）

> 本文档记录项目早期从调研收敛至**油猴脚本（Tampermonkey / Violentmonkey）**真实运行场景的设计与演进方案；已合入 `q2/q4/q5/q6/q7` 确认决策，并于 2026-12-16 结合真机实战评估重构 `q1/q3` 与 `L2/L3` 演进路线——**全程以 `Alt+Shift+S` 页面浮窗为主入口，不再依赖 Chrome DevTools 扩展或远程调试端口**。

### 实施计划 (Implementation Plan)

#### 1. 目标概述 (Goal)
在保留日常 Chrome 真实登录态、**免开 F12 / 远程调试端口**与极低 Token 开销（单轮增量 ~300 tokens，省去整页快照 85%~95% 开销）的前提下，打通 **「`Alt+Shift+S` 浮窗拾取与需求录入（可选粘贴 DevTools AI 摘要）→ 本地零依赖中转（定向派发、多轮会话追加与定向探针）→ Antigravity 生成油猴候选脚本与验收断言 → 真实油猴沙箱自动执行回传 → 自动修正（≤3 轮）→ 一键安装正式 `.user.js`」** 的最小闭环，并在协议层平滑演进至 **L2 浮窗层级拾取增强** 与 **L3 浮窗内免切窗自动唤醒多轮闭环**。

- **核心解决痛点（Why）**：避免 `chrome-devtools-mcp` 全页 A11y 快照/截图在多轮对话中滚雪球消耗 Token，同时免去开启 F12 挤占屏幕、折腾远程调试端口或人工搬运代码与报错的摩擦。
- **非目标（Non-Goals）**：
  - 不做独立 Chrome DevTools 扩展（日常浮窗拾取已更顺手，极少数隐蔽节点用内置 Console 一行 `__agBridge.pushSpec({ el: $0 })` 或 `probe` 探针兜底）；
  - 不强依赖 Chrome 远程调试端口与 `chrome-devtools-mcp` 的 `get_devtools_comments` 评论框；
  - 不抓整页无障碍树快照或全量网络包（严格限制单次传输载荷，防止上下文膨胀）。

##### 决策状态表（`q2/q4/q5/q6/q7` 已采纳锁定，`q1/q3` 已按实战评估更新）

```toon
ambiguities[7]{id,topic,decision,status}:
  q1,通道选型与Token控制,采用node:http+桥接油猴强裁剪JSON回传(单轮仅~300tokens)；摒弃DevTools调试端口方案改走本地wait-spec自动唤醒,updated
  q2,网页CSP与HTTPS拦截,桥接油猴统一走GM_xmlhttpRequest(@connect 127.0.0.1)绕过CSP与混合内容拦截,settled
  q3,采集层与多轮升级路线,以Alt+Shift+S浮窗为主入口免开F12；保留Console直推$0作逃生口并演进至L2浮窗层级拾取与L3免切窗自动闭环,updated
  q4,GM权限与run-at时机,桥接油猴预置常用@grant注入沙箱；document-start走GM缓存+自动重载,settled
  q5,多轮重跑的副作用清理,统一打data-ag-task标记并约定__agCleanup钩子；重度污染走刷新重跑,settled
  q6,passed判定与异步等待,候选包强制附带verify断言函数(默认3000ms轮询等待SPA异步渲染),settled
  q7,闭环自动化与转正安装,CLI阻塞长轮询自动改3轮封顶；通过后输出dist/*.user.js供一键安装,settled
```

---

#### 2. 技术方案 (Technical Approach)

- **核心逻辑**：
  1. **面向多轮交互的 3 个零成本协议接缝（本次 L1 直接内建）**：
     - **会话增量流（`sessionId` + `turns[]`）**：`POST /api/spec` 支持在同一 `sessionId` 下连续追加多轮上下文（例如第 1 轮做好按钮，第 2 轮你在 DevTools 选中新弹窗节点追加一条需求与 AI 分析，不覆盖前序约束）。
     - **采集源解耦（`source` 字段标准化）**：`bridge.mjs` 不绑定油猴浮窗 UI，统一接收 `source: "harness-picker" | "devtools-console" | "devtools-ext" | "mcp-comment"`，未来新增采集端无需修改服务端与执行沙箱。
     - **双向指令模式（`mode: "run" | "probe"`）**：当首轮验收未命中目标节点时，Antigravity 可下发轻量只读 `mode: "probe"` 探针（如查询目标父容器 2 层 DOM 骨架或某元素 `getComputedStyle`，返回限长 ≤1500 字符），仅花 ~200 tokens 精准排障，无需盲猜或拉取整页快照。
  2. **多轮交互三级平滑升级路线（L1 → L2 → L3，全程免开 F12 与远程调试端口）**：

```toon
upgrade_tiers[3]{tier,collector_change,bridge_and_sandbox_change,unlocks}:
  L1_MVP(已落地v1.0.3),Alt+Shift+S浮窗拾取+可选AI摘要+Console逃生口,定向派发+友好状态页+probe/run沙箱+双击启动+工作流Skill,免开F12与调试端口跑通多轮自动修复与一键打包安装
  L2_浮窗拾取增强(已落地v1.1.2),浮窗拾取支持Shift+滚轮与↑↓←→切父子兄弟及ShadowDOM穿越+Shift冻结防抖+display:contents聚合框+面板二次微调+可选局部计算样式,bridge.mjs零改动；仅增量更新harness.user.js至v1.1.2,不进DevTools也能精准选中外层容器与关键样式
  L3_浮窗免切窗多轮闭环(已落地v1.2.0),浮窗内置自动唤醒开关、中止/重跑控制、实时进度时间线、AI总结框与验收通过后的一键永久安装条,bridge.mjs新增session_state.json状态流、agy CLI无头自动唤醒与-r续聊、/api/session/state长轮询、/api/spec/wait、/api/agent/cancel及/api/build-dist,网页提交即后台拉起agy完成实测与打包并直接在浮窗一键安装(全程免切窗免F12且维持~300tokens/轮)
```

  3. **油猴专属数据契约（3 份强裁剪 JSON）**：
     - `workspace/latest_spec.json`（多轮采集侧 → Antigravity）：
       ```json
       {
         "sessionId": "sess-20261215-01",
         "url": "https://example.com/app",
         "matchPattern": "https://example.com/*",
         "runAt": "document-idle",
         "turns": [
           {
             "turn": 1,
             "source": "harness-picker",
             "targetSelector": "div.toolbar > button.export-btn",
             "outerHTMLSnippet": "<button class=\"export-btn\">...</button>",
             "devtoolsAiSummary": "DevTools AI 分析要点：路由切换后由 React 异步挂载...",
             "userGoal": "在导出按钮旁增加一键复制 Markdown 按钮"
           }
         ]
       }
       ```
     - `workspace/candidate.json`（Antigravity → Chrome 油猴沙箱）：
       ```json
       {
         "sessionId": "sess-20261215-01",
         "round": 1,
         "mode": "run",
         "runAt": "document-idle",
         "cleanupMode": "hook",
         "grants": ["GM_addStyle", "GM_setClipboard"],
         "timeoutMs": 3000,
         "scriptCode": "/* mode=run 时为业务脚本；mode=probe 时为只读局部诊断表达式 */",
         "verifyCode": "/* mode=run 时必填：返回 { passed: Boolean, evidence: String } */"
       }
       ```
     - `workspace/latest_result.json`（Chrome 油猴沙箱 → Antigravity）：
       ```json
       {
         "sessionId": "sess-20261215-01",
         "round": 1,
         "mode": "run",
         "passed": false,
         "evidence": "3000ms 内未找到 [data-ag-task='sess-20261215-01'] 按钮",
         "probeOutput": null,
         "matchedTargetCount": 0,
         "runtimeExceptions": [],
         "consoleErrors": [],
         "urlAfter": "https://example.com/app"
       }
       ```
  4. **油猴沙箱模拟、热重跑清理与安全护栏**：
     - `harness.user.js` 头部预声明高频权限：`GM_addStyle`、`GM_setValue`、`GM_getValue`、`GM_deleteValue`、`GM_xmlhttpRequest`、`GM_setClipboard`、`GM_registerMenuCommand`、`unsafeWindow`，封装注入执行沙箱。
     - 重跑前调用 `window.__agCleanup?.()` 并清除 `[data-ag-task]` 节点与样式；`document-start` 或 `cleanupMode: "reload"` 走 `GM_setValue` 缓存 + `location.reload()` 抢先执行。

```toon
guardrails[4]{risk,mitigation}:
  任意网页盲打本地端口触发RCE,仅监听127.0.0.1且不返回CORS头(阻断普通网页fetch)+强制校验X-Bridge-Token
  死循环自动重试烧光模型配额,单任务最多自动迭代3轮(maxRounds=3)；超限立即停机输出差异报告交人工介入
  Console噪音误导修复方向,仅捕获候选脚本执行窗口期内的自身异常、unhandledrejection与console.error
  ShadowDOM或iframe内元素失灵,拾取器记录composedPath与frameUrl；iframe场景在元数据显式标注allFrames需求
```

- **依赖变更**：
  - **零新增 `npm` / `pip` 第三方依赖**。本地服务仅用本机 Node.js（`v26.14.0`）内置标准库（`node:http`、`node:fs/promises`、`node:crypto`、`node:path`）；浏览器端复用 Tampermonkey / Violentmonkey 原生能力。

---

#### 3. 涉及文件 (Affected Files)

- `bridge.mjs`
- `harness.user.js`
- `workspace/latest_spec.json`（运行时自动生成）
- `workspace/candidate.json`（运行时自动生成）
- `workspace/latest_result.json`（运行时自动生成）
- `dist/<slug>.user.js`（验收通过后输出）

```toon
files[5]{path,role,do}:
  bridge.mjs,本地中转与CLI,Node标准库HTTP服务(127.0.0.1:4317)+Token鉴权+sessionId多轮追加+wait-result阻塞等待
  harness.user.js,浏览器侧常驻油猴,元素拾取/粘贴AI结论多轮上报+响应run执行与probe局部探针+异常捕获回传
  workspace/latest_spec.json,多轮会话契约(运行时),按sessionId保留turns增量历史、source采集源标识、选择器、局部HTML与AI摘要
  workspace/candidate.json,指令契约(运行时),支持mode=run(执行业务代码+verify断言)与mode=probe(只读定向探针)
  dist/<slug>.user.js,最终交付产物,验证通过后拼装完整UserScript元数据头并通过/install/*.user.js唤起安装
```

---

#### 4. 验证步骤 (Verification)
- [x] 步骤 1（约 15 分钟）：编写 `bridge.mjs` 并运行内置 `self-test` 断言自检——校验 `X-Bridge-Token` 403 鉴权、禁 CORS 头、`sessionId` 多轮 `turns[]` 追加、以及 `spec → candidate(probe/run) → wait-result` 完整流转。
- [x] 步骤 2（约 15 分钟）：编写并在 Tampermonkey 安装 `harness.user.js`，在严格 CSP 的 HTTPS 页面按 `Alt+Shift+S` 提交第 1 轮规格与第 2 轮增量追问，确认 `turns` 累积落盘无 CSP 报错。
- [x] 步骤 3（约 15 分钟）：多轮探针与自动修复实测——第 1 轮故意给偏差选择器触发 `passed: false`，下发一次 `mode: "probe"` 探明父节点真实类名后自动提交第 2 轮 `mode: "run"`，确认旧 DOM 清理干净且 `passed: true`。
- [x] 步骤 4（约 5 分钟）：转正安装验收——生成带完整 `// ==UserScript==` 头部的 `dist/demo.user.js`，通过 `http://127.0.0.1:4317/install/demo.user.js` 唤起 Tampermonkey 原生安装界面。
- [x] 步骤 5（L2 浮窗拾取增强）：运行 `node tests/verify-harness-l2.mjs`，在严格 CSP + Trusted Types + Shadow DOM 页面实测普通滚轮放行翻页、`Shift` 预热提示、多目标防 Proxy 降级与去重、`Shift+滚轮`（兼容 Windows `deltaX` 与 `deltaMode`）与 `Shift` 冻结防抖、`display: contents` 包裹盒聚合、方向键层级导航、`Enter` 锁定、面板 `↑ 父级`/`↓ 子级` 二次微调与可选 `[ComputedStyle]` 摘要附加，确认 `bridge.mjs` 零改动且全程零异常。
- [x] 步骤 6（L3 浮窗免切窗自动闭环）：运行 `node bridge.mjs self-test`（23 项协议与 L3 状态流/续聊/取消/并发 409/打包自检）、`node tests/verify-l3.mjs`（严格 CSP + Trusted Types 浮窗闭环与兜底打包/新会话重置）及 `node tests/verify-l3.mjs --real-agy`（真实拉起本机 `agy.exe` 自动实测并生成一键安装脚本），全程零报错通过。
