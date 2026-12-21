#!/usr/bin/env node
/**
 * L3 浮窗免切窗自动唤醒多轮闭环端到端验证（零第三方依赖）
 * - 默认模式：使用可控 mock agentRunner 验证完整 L3 协议、浮窗时间线、续聊 (-r)、并发 409、中止与一键安装
 * - --real-agy 模式：真实拉起本机 agy.exe 在无头 Chrome 严格 CSP + Trusted Types 页面跑通端到端闭环
 */

import http from 'node:http';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const ROOT_DIR = path.resolve(import.meta.dirname, '..');
const { createBridgeServer, requestBridge } = await import(
  pathToFileURL(path.join(ROOT_DIR, 'bridge.mjs')).href
);

async function resolveChromePath() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      await fs.access(p);
      return p;
    } catch {
      // 继续尝试下一个候选路径
    }
  }
  throw new Error('未找到本机 Chrome 可执行文件，可通过环境变量 CHROME_PATH 指定');
}

class CdpSession {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
  }

  async connect() {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener('error', (e) => reject(e), { once: true });
    });
    this.ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const h of this.listeners.get(msg.method) || []) h(msg.params);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, []);
    this.listeners.get(method).push(fn);
  }

  send(method, params = {}) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function startTestTargetSite() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>L3 Closed-Loop Verification</title>
  <style>
    body { margin: 0; padding: 24px; font-family: sans-serif; }
    #target-banner, #promo-box { padding: 14px; background: #fee2e2; color: #991b1b; margin-bottom: 12px; }
    #footer-tip { padding: 10px; background: #fef3c7; color: #92400e; }
    #main-content { padding: 14px; background: #ecfdf5; color: #065f46; }
  </style>
</head>
<body>
  <div id="target-banner">测试广告横幅</div>
  <div id="promo-box">推广横幅</div>
  <div id="main-content">正文内容保留</div>
  <div id="footer-tip">底部浮层提示</div>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-eval'; connect-src 'none'; require-trusted-types-for 'script'",
    });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/l3-test`,
    close: () => new Promise((r) => server.close(r)),
  };
}

async function launchHeadlessChrome(chromePath, userDataDir) {
  const proc = spawn(
    chromePath,
    [
      '--headless=new',
      '--disable-gpu',
      '--no-first-run',
      '--no-default-browser-check',
      '--window-size=1280,840',
      '--remote-debugging-port=0',
      `--user-data-dir=${userDataDir}`,
      'about:blank',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  const browserWs = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => reject(new Error(`Chrome 启动超时: ${stderrBuf}`)), 15000);
    proc.stderr.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\r\n]+)/);
      if (m) {
        clearTimeout(timer);
        resolve({ port: Number(m[2]) });
      }
    });
    proc.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`Chrome 异常退出 code=${code}: ${stderrBuf}`));
    });
  });

  const listRes = await fetch(`http://127.0.0.1:${browserWs.port}/json/list`);
  const targets = await listRes.json();
  const pageTarget = targets.find((t) => t.type === 'page');
  assert.ok(pageTarget, '未找到 Chrome page target');
  return {
    pageWsUrl: pageTarget.webSocketDebuggerUrl,
    kill: () => {
      try {
        proc.kill();
      } catch {}
    },
  };
}

async function setupBrowserHarness(cdp, bridge, targetSiteUrl) {
  const runtimeErrors = [];
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  cdp.on('Runtime.exceptionThrown', (params) => {
    runtimeErrors.push(params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'Unknown');
  });

  const loadDone = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
  await cdp.send('Page.navigate', { url: targetSiteUrl });
  await loadDone;

  const frameTree = await cdp.send('Page.getFrameTree');
  const frameId = frameTree.frameTree.frame.id;
  const { executionContextId: ctxId } = await cdp.send('Page.createIsolatedWorld', {
    frameId,
    worldName: 'Tampermonkey_L3_Verify',
    grantUniveralAccess: true,
  });

  await cdp.send('Runtime.addBinding', { name: '__cdpGmXhr', executionContextId: ctxId });
  cdp.on('Runtime.bindingCalled', async (ev) => {
    if (ev.name !== '__cdpGmXhr') return;
    const reqInfo = JSON.parse(ev.payload);
    try {
      const u = new URL(reqInfo.url);
      const r = await requestBridge({
        host: u.hostname,
        port: Number(u.port),
        method: reqInfo.method,
        path: `${u.pathname}${u.search}`,
        token: reqInfo.headers?.['X-Bridge-Token'],
        body: reqInfo.data ? JSON.parse(reqInfo.data) : undefined,
      });
      await cdp.send('Runtime.evaluate', {
        contextId: ctxId,
        expression: `window.__cdpGmXhrResolve(${JSON.stringify(reqInfo.id)}, ${JSON.stringify({ status: r.statusCode, responseText: r.text })})`,
      }).catch(() => {});
    } catch (err) {
      await cdp.send('Runtime.evaluate', {
        contextId: ctxId,
        expression: `window.__cdpGmXhrReject(${JSON.stringify(reqInfo.id)}, ${JSON.stringify(err.message)})`,
      }).catch(() => {});
    }
  });

  const installRes = await requestBridge({
    port: bridge.port,
    method: 'GET',
    path: '/install/harness.user.js',
  });
  assert.equal(installRes.statusCode, 200);
  assert.match(installRes.text, /@version\s+1\.4\./, 'harness.user.js 应为 v1.4.x');
  const harnessSource = installRes.text.replace(
    "const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:4317';",
    `const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:${bridge.port}';`
  );

  const evalIso = async (expr) => {
    const res = await cdp.send('Runtime.evaluate', {
      contextId: ctxId,
      expression: expr,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    }
    return res.result.value;
  };

  await evalIso(`(() => {
    const store = new Map();
    const pending = new Map();
    let seq = 1;
    window.__openedUrls = [];
    window.open = (url) => { window.__openedUrls.push(String(url)); return null; };
    window.__cdpGmXhrResolve = (id, payload) => {
      const cb = pending.get(id);
      pending.delete(id);
      cb?.onload?.(payload);
    };
    window.__cdpGmXhrReject = (id, msg) => {
      const cb = pending.get(id);
      pending.delete(id);
      cb?.onerror?.(new Error(msg));
    };
    window.GM_getValue = (k, d) => (store.has(k) ? store.get(k) : d);
    window.GM_setValue = (k, v) => store.set(k, v);
    window.GM_deleteValue = (k) => store.delete(k);
    window.GM_addStyle = (css) => { const s = document.createElement('style'); s.textContent = css; document.head.appendChild(s); return s; };
    window.GM_setClipboard = () => {};
    window.GM_registerMenuCommand = () => {};
    window.GM_xmlhttpRequest = (opts) => {
      const id = String(seq++);
      pending.set(id, opts);
      window.__cdpGmXhr(JSON.stringify({ id, method: opts.method, url: opts.url, headers: opts.headers, data: opts.data }));
    };
    window.unsafeWindow = window;
  })()`);

  await evalIso(harnessSource);
  return { evalIso, runtimeErrors };
}

async function waitUntil(fn, timeoutMs = 15000, stepMs = 120) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val) return val;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  throw new Error(`等待条件超时 (${timeoutMs}ms)`);
}

async function runMockL3Verify() {
  const chromePath = await resolveChromePath();
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-l3-verify-'));
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const distDir = path.join(tmpRoot, 'dist');
  const chromeProfile = path.join(tmpRoot, 'chrome-profile');

  const runnerCalls = [];
  const openedCliWindows = [];
  let runnerMode = 'normal'; // 'normal' | 'no-dist' | 'slow' | 'console-only' | 'direct-exec'
  let tokenRef = '';

  const bridge = await createBridgeServer({
    workspaceDir,
    distDir,
    harnessPath: path.join(ROOT_DIR, 'harness.user.js'),
    port: 0,
    autoRun: true,
    openCliWindow: true,
    openWindowFn: async (url) => {
      openedCliWindows.push(url);
      return { opened: true, url };
    },
    agentRunner: async ({ spec, selectedModel, selectedModelPreset, resumeConversationId, port, onEvent, signal }) => {
      const callIdx = runnerCalls.length + 1;
      const latestTurn = Array.isArray(spec.turns) && spec.turns.length > 0 ? spec.turns[spec.turns.length - 1] : null;
      runnerCalls.push({
        callIdx,
        sessionId: spec.sessionId,
        turns: spec.turns.length,
        taskMode: latestTurn?.taskMode || spec.taskMode || '',
        resumeConversationId,
        selectedModel,
        planner: selectedModelPreset?.planner || null,
      });
      const convId = resumeConversationId || 'conv-l3-e2e';
      onEvent?.({ type: 'init', conversationId: convId, model: 'mock-l3' });

      if (runnerMode === 'slow') {
        onEvent?.({ type: 'tool', toolName: 'run_command', text: '正在执行慢任务验证…' });
        await new Promise((resolve) => {
          signal?.addEventListener('abort', resolve, { once: true });
        });
        return { ok: false, cancelled: true, conversationId: convId, summary: '已中止' };
      }
      if (runnerMode === 'console-only') {
        onEvent?.({ type: 'tool', toolName: 'read_file', text: '正在读取控制台追问…' });
        onEvent?.({ type: 'delta', text: '流式回复预览…' });
        return { ok: true, cancelled: false, conversationId: convId, summary: `控制台追问第 ${spec.turns.length} 轮已完成` };
      }
      if (runnerMode === 'direct-exec') {
        onEvent?.({ type: 'tool', toolName: 'run_command', text: '正在推送指令至当前网页执行…' });
        const execPost = await requestBridge({
          port,
          method: 'POST',
          path: '/api/candidate',
          token: tokenRef,
          body: {
            sessionId: spec.sessionId,
            round: 1,
            mode: 'exec',
            scriptCode: "const p = document.querySelector('#promo-box'); if (p) p.textContent = '已由非沙箱直接操作修改'; return { ok: true, text: p?.textContent || '' };",
          },
        });
        assert.equal(execPost.statusCode, 200);
        const execWait = await requestBridge({
          port,
          method: 'GET',
          path: `/api/result?candidateId=${encodeURIComponent(execPost.json.candidate.candidateId)}&waitMs=10000`,
          token: tokenRef,
        });
        assert.equal(execWait.statusCode, 200);
        assert.equal(execWait.json.mode, 'exec');
        assert.equal(execWait.json.passed, true);
        return {
          ok: true,
          cancelled: false,
          conversationId: convId,
          summary: '已通过非沙箱模式直接修改页面元素',
        };
      }

      onEvent?.({ type: 'tool', toolName: 'write_file', text: '正在编写候选油猴脚本…' });

      // Turn 1 先发 probe 探针验证双向链路
      if (spec.turns.length === 1 && runnerMode === 'normal') {
        const probePost = await requestBridge({
          port,
          method: 'POST',
          path: '/api/candidate',
          token: tokenRef,
          body: {
            sessionId: spec.sessionId,
            round: 1,
            mode: 'probe',
            scriptCode: "return document.querySelector('#target-banner')?.textContent || '';",
          },
        });
        assert.equal(probePost.statusCode, 200);
        const probeWait = await requestBridge({
          port,
          method: 'GET',
          path: `/api/result?candidateId=${encodeURIComponent(probePost.json.candidate.candidateId)}&waitMs=10000`,
          token: tokenRef,
        });
        assert.equal(probeWait.statusCode, 200);
        assert.equal(probeWait.json.probeOutput, '测试广告横幅');
      }

      onEvent?.({ type: 'tool', toolName: 'run_command', text: '正在推送候选脚本至网页沙箱验证…' });
      const hideFooter = spec.turns.length >= 2;
      const scriptCode = hideFooter
        ? "GM_addStyle('#target-banner, #footer-tip { display: none !important; }');"
        : "GM_addStyle('#target-banner { display: none !important; }');";
      const verifyCode = hideFooter
        ? "const b = getComputedStyle(document.querySelector('#target-banner')).display; const f = getComputedStyle(document.querySelector('#footer-tip')).display; return { passed: b === 'none' && f === 'none', evidence: '横幅与底部提示均已隐藏' };"
        : "const b = getComputedStyle(document.querySelector('#target-banner')).display; return { passed: b === 'none', evidence: '已隐藏测试广告横幅' };";

      const runPost = await requestBridge({
        port,
        method: 'POST',
        path: '/api/candidate',
        token: tokenRef,
        body: {
          sessionId: spec.sessionId,
          round: 1,
          mode: 'run',
          grants: ['GM_addStyle'],
          scriptCode,
          verifyCode,
        },
      });
      assert.equal(runPost.statusCode, 200);

      const runWait = await requestBridge({
        port,
        method: 'GET',
        path: `/api/result?candidateId=${encodeURIComponent(runPost.json.candidate.candidateId)}&waitMs=10000`,
        token: tokenRef,
      });
      assert.equal(runWait.statusCode, 200);
      assert.equal(runWait.json.passed, true);

      if (runnerMode !== 'no-dist') {
        onEvent?.({ type: 'tool', toolName: 'run_command', text: '正在打包正式油猴脚本…' });
        const buildRes = await requestBridge({
          port,
          method: 'POST',
          path: '/api/build-dist',
          token: tokenRef,
          body: { slug: 'l3-test-hide', name: `L3 隐藏元素 (${spec.turns.length}轮)` },
        });
        assert.equal(buildRes.statusCode, 200);
      }

      return {
        ok: true,
        cancelled: false,
        conversationId: convId,
        summary: `第 ${spec.turns.length} 轮实测通过：${runWait.json.evidence}`,
      };
    },
  });
  tokenRef = bridge.token;
  const targetSite = await startTestTargetSite();

  let chrome = null;
  let cdp = null;

  try {
    chrome = await launchHeadlessChrome(chromePath, chromeProfile);
    cdp = new CdpSession(chrome.pageWsUrl);
    await cdp.connect();

    const { evalIso, runtimeErrors } = await setupBrowserHarness(cdp, bridge, targetSite.url);

    // 1. 唤起 Alt+Shift+S 面板校验初始 UI（含任务模式选择器、桌面版 Orchestrator 模型选择器，已取消面板内对话/时间线区域）
    const initUi = await evalIso(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyS', key: 'S', bubbles: true, cancelable: true }));
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      const autoRun = sr.querySelector('input[aria-label="自动唤醒 Antigravity 执行"]');
      const submitBtn = sr.querySelector('.ag-btn-primary');
      const taskModeSelect = sr.querySelector('select[aria-label="任务模式"]');
      const runAtSelect = sr.querySelector('select[aria-label="油猴 @run-at 时机"]');
      const runAtField = runAtSelect ? runAtSelect.closest('.ag-field') : null;
      const taskModeOptions = taskModeSelect ? Array.from(taskModeSelect.options).map((o) => o.value) : [];
      const defaultTaskMode = taskModeSelect?.value || '';
      taskModeSelect.value = 'direct';
      taskModeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      const runAtHiddenInDirect = Boolean(runAtField && runAtField.classList.contains('ag-hidden'));
      taskModeSelect.value = 'auto';
      taskModeSelect.dispatchEvent(new Event('change', { bubbles: true }));
      const runAtRestoredInAuto = Boolean(runAtField && !runAtField.classList.contains('ag-hidden'));
      const modelSelect = sr.querySelector('select[aria-label="选择模型"]');
      const modelOptions = modelSelect ? Array.from(modelSelect.options).map((o) => o.value) : [];
      return {
        title: sr.querySelector('.ag-title')?.textContent || '',
        autoRunChecked: autoRun?.checked,
        submitText: submitBtn?.textContent || '',
        taskModeOptions,
        defaultTaskMode,
        runAtHiddenInDirect,
        runAtRestoredInAuto,
        modelOptions,
        defaultSelectedModel: modelSelect?.value || '',
        hasL3Section: Boolean(sr.querySelector('.ag-l3-section')),
        hasL3Timeline: Boolean(sr.querySelector('.ag-l3-timeline')),
        hasL3Summary: Boolean(sr.querySelector('.ag-l3-summary')),
      };
    })()`);
    assert.match(initUi.title, /v1\.4\.0/);
    assert.equal(initUi.autoRunChecked, true, '默认必须勾选自动唤醒');
    assert.equal(initUi.submitText, '提交并自动执行');
    assert.deepEqual(initUi.taskModeOptions, ['auto', 'direct', 'userscript', 'script'], '任务模式选择器应包含 4 种通用模式');
    assert.equal(initUi.defaultTaskMode, 'auto');
    assert.equal(initUi.runAtHiddenInDirect, true, '选择 direct 模式时应隐藏油猴专属 @run-at');
    assert.equal(initUi.runAtRestoredInAuto, true, '切回 auto 模式时应恢复显示 @run-at');
    assert.equal(initUi.modelOptions.length, 10, '浮窗模型选择器应包含全部 10 档桌面版 Orchestrator 模型');
    assert.equal(initUi.modelOptions.every((id) => id.startsWith('orchestrator:')), true, '所有模型选项必须为 Orchestrator');
    assert.equal(initUi.modelOptions.includes('orchestrator:claude-opus-5-5-high'), true);
    assert.equal(initUi.modelOptions.includes('orchestrator:gemini-4-neon-xhigh'), true);
    assert.equal(initUi.modelOptions.includes('orchestrator:gemini-4-carbon-high'), true);
    assert.equal(initUi.defaultSelectedModel, 'orchestrator:gemini-4-neon-high');
    assert.equal(initUi.hasL3Section, false, '面板内不得存在 L3 对话进度区');
    assert.equal(initUi.hasL3Timeline, false, '面板内不得存在对话时间线');
    assert.equal(initUi.hasL3Summary, false, '面板内不得存在 AI 总结框');

    // 验证 /api/spec 拒绝非白名单模型
    const badSpecRes = await requestBridge({
      port: bridge.port,
      method: 'POST',
      path: '/api/spec',
      token: bridge.token,
      body: { sessionId: 'sess-invalid-model', url: targetSite.url, userGoal: '测试非法模型', model: 'gemini-4-hydrogen-low' },
    });
    assert.equal(badSpecRes.statusCode, 400, '/api/spec 非法 model 必须被拦截返回 400');

    // 2. Turn 1：在浮窗选中 Claude Opus 5.5 (High) 提交并自动唤醒 CLI 打开新窗口 + probe + run + build-dist
    await evalIso(`(() => {
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      const modelSelect = sr.querySelector('select[aria-label="选择模型"]');
      modelSelect.value = 'orchestrator:claude-opus-5-5-high';
      modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
      sr.querySelector('input[aria-label="目标 CSS 选择器"]').value = '#target-banner';
      sr.querySelector('textarea[aria-label="本轮需求或追问"]').value = '隐藏测试广告横幅';
      sr.querySelector('.ag-btn-primary').click();
    })()`);

    const turn1Ui = await waitUntil(async () => {
      return await evalIso(`(() => {
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        const installA = sr.querySelector('.ag-btn-install');
        const statusText = sr.querySelector('.ag-status')?.textContent || '';
        if (!installA || !statusText.includes('验收通过')) return null;
        return {
          statusText,
          installHref: installA.getAttribute('href') || '',
          installText: installA.textContent || '',
          bannerDisplay: getComputedStyle(document.querySelector('#target-banner')).display,
          hasTimeline: Boolean(sr.querySelector('.ag-l3-timeline')),
        };
      })()`);
    }).catch(async (err) => {
      const diag = await evalIso(`(() => {
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        return {
          status: sr.querySelector('.ag-status')?.textContent,
          installHref: sr.querySelector('.ag-btn-install')?.getAttribute('href'),
        };
      })()`).catch(() => null);
      const srvState = await requestBridge({ port: bridge.port, method: 'GET', path: '/api/session/state', token: bridge.token }).catch(() => null);
      throw new Error(`${err.message} | UI=${JSON.stringify(diag)} | SRV=${JSON.stringify(srvState?.json?.state)}`);
    });

    assert.equal(turn1Ui.bannerDisplay, 'none', '真实沙箱应隐藏 #target-banner');
    assert.equal(turn1Ui.hasTimeline, false, '执行完成后面板仍不得显示对话时间线');
    assert.match(turn1Ui.installHref, /\/install\/l3-test-hide\.user\.js$/);
    assert.equal(openedCliWindows.length, 1, '第 1 轮唤醒 CLI 必须打开独立浏览器窗口');
    assert.match(openedCliWindows[0], new RegExp(`^http://127\\.0\\.0\\.1:${bridge.port}/console\\?session=`));
    assert.equal(runnerCalls[0].selectedModel, 'orchestrator:claude-opus-5-5-high');
    assert.equal(runnerCalls[0].planner, 'Claude Opus 5.5 (High)');

    // 校验安装链接可直接 HTTP 200 拉取带 UserScript 头的正式脚本
    const distFetch = await requestBridge({ port: bridge.port, method: 'GET', path: '/install/l3-test-hide.user.js' });
    assert.equal(distFetch.statusCode, 200);
    assert.match(distFetch.text, /\/\/ ==UserScript==/);

    // 3. Turn 2：切换模型为 Gemini 4 Carbon (High) 并同会话追问续聊 (-r)
    await evalIso(`(() => {
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      const modelSelect = sr.querySelector('select[aria-label="选择模型"]');
      modelSelect.value = 'orchestrator:gemini-4-carbon-high';
      modelSelect.dispatchEvent(new Event('change', { bubbles: true }));
      sr.querySelector('input[aria-label="目标 CSS 选择器"]').value = '#footer-tip';
      sr.querySelector('textarea[aria-label="本轮需求或追问"]').value = '底部浮层提示也隐藏';
      sr.querySelector('.ag-btn-primary').click();
    })()`);

    const turn2Ui = await waitUntil(async () => {
      return await evalIso(`(() => {
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        const statusText = sr.querySelector('.ag-status')?.textContent || '';
        const footerDisplay = getComputedStyle(document.querySelector('#footer-tip')).display;
        if (footerDisplay !== 'none' || !statusText.includes('第 2 轮验收通过')) return null;
        return {
          statusText,
          footerDisplay,
          mainDisplay: getComputedStyle(document.querySelector('#main-content')).display,
          sessionId: sr.querySelector('input[aria-label="会话 ID"]').value,
        };
      })()`);
    });
    assert.equal(runnerCalls.length, 2);
    assert.equal(runnerCalls[0].resumeConversationId, null);
    assert.equal(runnerCalls[1].resumeConversationId, 'conv-l3-e2e', '第 2 轮续聊必须继承同一 conversationId');
    assert.equal(runnerCalls[1].selectedModel, 'orchestrator:gemini-4-carbon-high');
    assert.equal(runnerCalls[1].planner, 'Gemini 4 Carbon (High)');
    assert.equal(turn2Ui.footerDisplay, 'none');
    assert.notEqual(turn2Ui.mainDisplay, 'none', '正文内容不得误隐藏');
    assert.equal(openedCliWindows.length, 2, '第 2 轮唤醒 CLI 也应触发打开独立窗口');

    // 4. 并发 409 防重入 + 浮窗「中止本轮」按钮
    runnerMode = 'slow';
    await evalIso(`(() => {
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      sr.querySelector('textarea[aria-label="本轮需求或追问"]').value = '慢任务第3轮';
      sr.querySelector('.ag-btn-primary').click();
    })()`);

    await waitUntil(async () => {
      return await evalIso(`(() => {
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        const cancelBtn = sr.querySelector('.ag-btn-danger');
        return Boolean(cancelBtn && !cancelBtn.classList.contains('ag-hidden'));
      })()`);
    });

    const conflictRes = await requestBridge({
      port: bridge.port,
      method: 'POST',
      path: '/api/spec',
      token: bridge.token,
      body: {
        sessionId: turn2Ui.sessionId,
        url: targetSite.url,
        userGoal: '并发请求测试',
        autoRun: true,
      },
    });
    assert.equal(conflictRes.statusCode, 409, '运行中并发 autoRun 提交必须返回 409');

    await evalIso(`(() => {
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      sr.querySelector('.ag-btn-danger').click();
    })()`);

    const cancelledUi = await waitUntil(async () => {
      return await evalIso(`(() => {
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        const statusText = sr.querySelector('.ag-status')?.textContent || '';
        const rerunBtn = Array.from(sr.querySelectorAll('button')).find((b) => b.textContent === '重新执行');
        if (!statusText.includes('已由用户中止') || !rerunBtn || rerunBtn.classList.contains('ag-hidden')) return null;
        return { statusText };
      })()`);
    });
    assert.match(cancelledUi.statusText, /已由用户中止/);

    // 5. 测试兜底「打包并一键永久安装」按钮（runner 未调用 build-dist 时）+ 「重新执行」开新窗口 + 「新会话」清空
    runnerMode = 'no-dist';
    await evalIso(`(() => {
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      const rerunBtn = Array.from(sr.querySelectorAll('button')).find((b) => b.textContent === '重新执行');
      rerunBtn.click();
    })()`);

    await waitUntil(async () => {
      if (runnerCalls.length < 4 || openedCliWindows.length < 4) return false;
      return await evalIso(`(() => {
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        const buildBtn = sr.querySelector('.ag-btn-install-build');
        const statusText = sr.querySelector('.ag-status')?.textContent || '';
        return Boolean(buildBtn && statusText.includes('第 3 轮验收通过'));
      })()`);
    });
    assert.equal(openedCliWindows.length, 4, '含慢任务第3轮与重新执行在内，共 4 次唤醒均应打开 CLI 浏览器窗口');

    await evalIso(`(() => {
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      sr.querySelector('.ag-btn-install-build').click();
    })()`);

    const afterPanelBuild = await waitUntil(async () => {
      return await evalIso(`(() => {
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        const installA = sr.querySelector('.ag-btn-install');
        if (!installA || window.__openedUrls.length === 0) return null;
        return {
          installHref: installA.getAttribute('href') || '',
          openedUrl: window.__openedUrls[0],
        };
      })()`);
    });
    assert.equal(afterPanelBuild.openedUrl, afterPanelBuild.installHref, '点击打包并安装应自动打开安装地址');

    // 点击「新会话」后安装条隐藏，且不存在对话区；随后在非沙箱 direct 模式验证 mode="exec" 不清场且不出打包条
    const afterNewSession = await evalIso(`(() => {
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      const newBtn = Array.from(sr.querySelectorAll('button')).find((b) => b.textContent === '新会话');
      newBtn.click();
      return {
        installHidden: sr.querySelector('.ag-install-bar')?.classList.contains('ag-hidden'),
        hasL3Section: Boolean(sr.querySelector('.ag-l3-section')),
      };
    })()`);
    assert.equal(afterNewSession.installHidden, true, '点击新会话后应隐藏安装条');
    assert.equal(afterNewSession.hasL3Section, false);

    runnerMode = 'direct-exec';
    await evalIso(`(() => {
      const keep = document.createElement('div');
      keep.id = 'keep-ag-task-node';
      keep.setAttribute('data-ag-task', 'keep-me');
      keep.textContent = '保留节点';
      document.body.appendChild(keep);
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      const tm = sr.querySelector('select[aria-label="任务模式"]');
      tm.value = 'direct';
      tm.dispatchEvent(new Event('change', { bubbles: true }));
      sr.querySelector('textarea[aria-label="本轮需求或追问"]').value = '直接修改 #promo-box 文案（非沙箱）';
      sr.querySelector('.ag-btn-primary').click();
    })()`);

    const directExecUi = await waitUntil(async () => {
      return await evalIso(`(() => {
        const promoText = document.querySelector('#promo-box')?.textContent || '';
        const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
        const statusText = sr.querySelector('.ag-status')?.textContent || '';
        if (promoText !== '已由非沙箱直接操作修改' || !statusText.includes('页面操作完成')) return null;
        return {
          promoText,
          statusText,
          keepNodeExists: Boolean(document.querySelector('#keep-ag-task-node')),
          installBarHidden: sr.querySelector('.ag-install-bar')?.classList.contains('ag-hidden'),
        };
      })()`);
    });
    assert.equal(directExecUi.keepNodeExists, true, 'direct/exec 模式不得触发油猴沙箱节点清理');
    assert.equal(directExecUi.installBarHidden, true, 'direct 模式不得出现油猴安装/打包条');
    assert.equal(runnerCalls[runnerCalls.length - 1].taskMode, 'direct');

    assert.deepEqual(runtimeErrors, [], `严格 CSP + Trusted Types 下存在意外异常: ${runtimeErrors.join('; ')}`);

    // 6. 真实打开内置 /console 独立对话窗口，验证非白屏、零异常、零 4xx/5xx，且可直接发送追问续聊
    const consoleErrors = [];
    const consoleHttpFailures = [];
    await cdp.send('Network.enable');
    cdp.on('Network.responseReceived', (params) => {
      if (params?.response?.status >= 400 && params.response.url.includes('/console')) {
        consoleHttpFailures.push(`${params.response.status} ${params.response.url}`);
      }
    });
    const consoleLoad = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
    await cdp.send('Page.navigate', { url: openedCliWindows[0] });
    await consoleLoad;

    const consoleInitial = await waitUntil(async () => {
      const r = await cdp.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const text = document.body?.innerText || '';
          const sel = document.getElementById('modelSelect');
          const tmSel = document.getElementById('taskModeSelect');
          if (!text.includes('直接修改 #promo-box 文案') || !sel || !tmSel) return null;
          return {
            textLen: text.length,
            hasUserPrompt: text.includes('直接修改 #promo-box 文案'),
            modelOptionCount: sel.options.length,
            taskModeOptionCount: tmSel.options.length,
            selectedModelValue: sel.value,
          };
        })()`,
      });
      return r?.result?.value || null;
    });
    assert.ok(consoleInitial.textLen > 50, '/console 页面不得白屏');
    assert.equal(consoleInitial.hasUserPrompt, true, '/console 应完整显示最新会话需求');
    assert.equal(consoleInitial.modelOptionCount, 10, '/console 模型选择器应包含 10 个选项');
    assert.equal(consoleInitial.taskModeOptionCount, 4, '/console 任务模式选择器应包含 4 个选项');

    // 在 /console 页面切换任务模式为 script、模型为 Gemini 4 Neon (Extra) 并发送追问，验证长轮询自动显示回复与透传
    runnerMode = 'console-only';
    await cdp.send('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const tmSel = document.getElementById('taskModeSelect');
        tmSel.value = 'script';
        tmSel.dispatchEvent(new Event('change', { bubbles: true }));
        const sel = document.getElementById('modelSelect');
        sel.value = 'orchestrator:gemini-4-neon-xhigh';
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        const input = document.getElementById('followupInput');
        input.value = '在独立窗口继续追问写 Playwright 脚本';
        document.getElementById('sendBtn').click();
      })()`,
    });
    const consoleFollowup = await waitUntil(async () => {
      const r = await cdp.send('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const text = document.body?.innerText || '';
          if (!text.includes('在独立窗口继续追问写 Playwright 脚本') || !text.includes('控制台追问第 2 轮已完成')) return null;
          return {
            ok: true,
            modelCode: document.getElementById('modelCode')?.textContent || '',
            modeCode: document.getElementById('modeCode')?.textContent || '',
          };
        })()`,
      });
      return r?.result?.value || null;
    });
    assert.equal(consoleFollowup.ok, true, '/console 页面应实时渲染追问与 CLI 回复');
    assert.equal(consoleFollowup.modelCode, 'Orchestrator · Gemini 4 Neon (Extra)');
    assert.equal(consoleFollowup.modeCode, '网页脚本（Playwright / 其他）');
    assert.equal(runnerCalls[runnerCalls.length - 1].taskMode, 'script');
    assert.equal(runnerCalls[runnerCalls.length - 1].selectedModel, 'orchestrator:gemini-4-neon-xhigh');
    assert.equal(runnerCalls[runnerCalls.length - 1].planner, 'Gemini 4 Neon (XHigh)');
    assert.deepEqual(consoleHttpFailures, [], `/console 页面存在失败请求: ${consoleHttpFailures.join('; ')}`);
    assert.deepEqual(runtimeErrors, [], `/console 页面存在运行时 JS 异常: ${runtimeErrors.join('; ')}`);
    assert.deepEqual(consoleErrors, []);

    console.log('[L3-VERIFY PASSED] 全部 L3 唤醒开 /console 独立对话窗口（非白屏/零报错/追问续聊）、无面板对话渲染、探针/执行、续聊(-r)、并发409、中止与一键打包断言通过！');
  } finally {
    if (cdp) cdp.close();
    if (chrome) chrome.kill();
    await targetSite.close().catch(() => {});
    await bridge.close().catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

async function runRealAgyL3Smoke() {
  const chromePath = await resolveChromePath();
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-l3-real-agy-'));
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const distDir = path.join(tmpRoot, 'dist');
  const chromeProfile = path.join(tmpRoot, 'chrome-profile');

  const bridge = await createBridgeServer({
    workspaceDir,
    distDir,
    harnessPath: path.join(ROOT_DIR, 'harness.user.js'),
    port: 0,
    autoRun: true,
    agyModel: process.env.BRIDGE_AGY_MODEL || 'gemini-4-carbon-low',
    agyTimeoutSec: 180,
  });
  const targetSite = await startTestTargetSite();

  let chrome = null;
  let cdp = null;

  try {
    chrome = await launchHeadlessChrome(chromePath, chromeProfile);
    cdp = new CdpSession(chrome.pageWsUrl);
    await cdp.connect();

    const { evalIso, runtimeErrors } = await setupBrowserHarness(cdp, bridge, targetSite.url);

    await evalIso(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyS', key: 'S', bubbles: true, cancelable: true }));
      const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
      sr.querySelector('input[aria-label="目标 CSS 选择器"]').value = '#promo-box';
      sr.querySelector('textarea[aria-label="本轮需求或追问"]').value = '隐藏 #promo-box 元素，且保留 #main-content 不受影响';
      sr.querySelector('.ag-btn-primary').click();
    })()`);

    console.log('[L3-REAL-AGY] 已在无头 Chrome 浮窗提交需求，等待真实 agy.exe 自动执行闭环...');

    const finalUi = await waitUntil(
      async () => {
        return await evalIso(`(() => {
          const sr = document.querySelector('[data-ag-harness="root"]').shadowRoot;
          const dot = sr.querySelector('.ag-dot');
          if (!dot || dot.classList.contains('ag-dot-running')) return null;
          const phase = sr.querySelector('.ag-l3-phase')?.textContent || '';
          const eventsCount = sr.querySelectorAll('.ag-ev-item').length;
          if (eventsCount === 0 || phase.includes('正在唤醒')) return null;
          return {
            isPassed: dot.classList.contains('ag-dot-passed'),
            isError: dot.classList.contains('ag-dot-error'),
            phase,
            summary: sr.querySelector('.ag-l3-summary')?.textContent || '',
            installHref: sr.querySelector('.ag-btn-install')?.getAttribute('href') || '',
            hasBuildBtn: Boolean(sr.querySelector('.ag-btn-install-build')),
            promoDisplay: getComputedStyle(document.querySelector('#promo-box')).display,
            mainDisplay: getComputedStyle(document.querySelector('#main-content')).display,
          };
        })()`);
      },
      180000,
      1000
    );

    assert.equal(finalUi.isError, false, `真实 agy 执行失败: ${finalUi.phase} | ${finalUi.summary}`);
    assert.equal(finalUi.isPassed, true, `真实 agy 未通过验收: ${finalUi.phase} | ${finalUi.summary}`);
    assert.equal(finalUi.promoDisplay, 'none', '#promo-box 必须已被真实隐藏');
    assert.notEqual(finalUi.mainDisplay, 'none', '#main-content 必须保持可见');
    assert.ok(finalUi.installHref || finalUi.hasBuildBtn, '验收通过后浮窗必须出现一键安装按钮或打包安装按钮');

    if (finalUi.installHref) {
      const u = new URL(finalUi.installHref);
      const distRes = await requestBridge({ port: bridge.port, method: 'GET', path: u.pathname });
      assert.equal(distRes.statusCode, 200);
      assert.match(distRes.text, /\/\/ ==UserScript==/);
    }

    assert.deepEqual(runtimeErrors, [], `真实端到端测试存在运行时异常: ${runtimeErrors.join('; ')}`);
    console.log(`[L3-REAL-AGY PASSED] 真实 agy.exe 端到端闭环通过！阶段="${finalUi.phase}" 安装地址="${finalUi.installHref || '(面板可一键打包)'}"`);
  } finally {
    if (cdp) cdp.close();
    if (chrome) chrome.kill();
    await targetSite.close().catch(() => {});
    await bridge.close().catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
  }
}

async function main() {
  if (process.argv.includes('--real-agy')) {
    await runRealAgyL3Smoke();
  } else {
    await runMockL3Verify();
  }
}

main().catch((err) => {
  console.error('[L3-VERIFY FAILED]', err);
  process.exit(1);
});
