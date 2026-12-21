#!/usr/bin/env node
/**
 * L2 浮窗层级拾取与可选局部计算样式端到端自检（零第三方依赖）
 * 复用本机 Chrome (--headless=new) + Node 原生 WebSocket CDP + 隔离端口 bridge.mjs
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

/** 启动严格 CSP + Trusted Types + 嵌套容器 + Shadow DOM + 可滚动长页面测试站点 */
async function startTestTargetSite() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>L2 Picker Verification</title>
  <style>
    body { margin: 0; padding: 24px; min-height: 2200px; font-family: sans-serif; }
    #shelf { display: flex; flex-direction: row; gap: 12px; padding: 16px; background: rgb(241, 245, 249); border-radius: 8px; }
    .card { display: flex; flex-direction: column; gap: 8px; padding: 12px; background: rgb(255, 255, 255); width: 220px; }
    .card-2 { display: flex; padding: 12px; background: rgb(226, 232, 240); width: 220px; }
    .header { display: flex; gap: 6px; padding: 4px; }
    .action-btn { display: inline-flex; padding: 6px 12px; color: rgb(15, 23, 42); font-size: 14px; }
    .icon-label { display: inline-block; padding: 2px 4px; }
    #shadow-host { display: block; margin-top: 20px; width: 260px; height: 60px; }
  </style>
</head>
<body>
  <div id="contents-wrapper" style="display: contents;">
    <section id="shelf" class="shelf-wrap">
      <div class="card" data-testid="primary-card">
        <div class="header">
          <button class="action-btn"><span class="icon-label">Shorts 标题</span></button>
        </div>
      </div>
      <div class="card-2" data-testid="sibling-card">
        <span>普通卡片</span>
      </div>
    </section>
  </div>
  <div id="shadow-host"></div>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy':
        "default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'; require-trusted-types-for 'script'",
    });
    res.end(html);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}/l2-test`,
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
      '--window-size=1280,800',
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

async function main() {
  const chromePath = await resolveChromePath();
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-l2-verify-'));
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const distDir = path.join(tmpRoot, 'dist');
  const chromeProfile = path.join(tmpRoot, 'chrome-profile');

  const bridge = await createBridgeServer({
    workspaceDir,
    distDir,
    harnessPath: path.join(ROOT_DIR, 'harness.user.js'),
    port: 0,
  });
  const targetSite = await startTestTargetSite();

  let chrome = null;
  let cdp = null;

  try {
    chrome = await launchHeadlessChrome(chromePath, chromeProfile);
    cdp = new CdpSession(chrome.pageWsUrl);
    await cdp.connect();

    const runtimeErrors = [];
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    cdp.on('Runtime.exceptionThrown', (params) => {
      runtimeErrors.push(params?.exceptionDetails?.exception?.description || params?.exceptionDetails?.text || 'Unknown');
    });

    const loadDone = new Promise((resolve) => cdp.on('Page.loadEventFired', resolve));
    await cdp.send('Page.navigate', { url: targetSite.url });
    await loadDone;

    const frameTree = await cdp.send('Page.getFrameTree');
    const frameId = frameTree.frameTree.frame.id;

    // 挂载开放 Shadow DOM 节点（严禁使用 innerHTML，保持 Trusted Types 干净）
    await cdp.send('Runtime.evaluate', {
      expression: `(() => {
        const host = document.getElementById('shadow-host');
        const sr = host.attachShadow({ mode: 'open' });
        const wrap = document.createElement('div');
        wrap.className = 'shadow-wrap';
        wrap.style.cssText = 'display:flex; padding:8px; background:#e0f2fe;';
        const btn = document.createElement('button');
        btn.className = 'shadow-btn';
        btn.textContent = 'Shadow 按钮';
        wrap.appendChild(btn);
        sr.appendChild(wrap);
      })()`,
    });

    // 在独立 Isolated World 模拟 Tampermonkey 沙箱加载带 Token 的 harness.user.js
    const { executionContextId: ctxId } = await cdp.send('Page.createIsolatedWorld', {
      frameId,
      worldName: 'Tampermonkey_L2_Verify',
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
        });
      } catch (err) {
        await cdp.send('Runtime.evaluate', {
          contextId: ctxId,
          expression: `window.__cdpGmXhrReject(${JSON.stringify(reqInfo.id)}, ${JSON.stringify(err.message)})`,
        });
      }
    });

    const installRes = await requestBridge({
      port: bridge.port,
      method: 'GET',
      path: '/install/harness.user.js',
    });
    assert.equal(installRes.statusCode, 200);
    assert.match(installRes.text, /@version\s+1\.(1\.[2-9]|[2-9]\.\d+)/, 'harness.user.js 版本应 >= 1.1.2');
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

    // 注入最小 GM_* 垫片 + 模拟 Tampermonkey Proxy 剥离 document.addEventListener 的 passive:false
    await evalIso(`(() => {
      const store = new Map();
      const pending = new Map();
      let seq = 1;
      const rawDocAdd = document.addEventListener.bind(document);
      document.addEventListener = function (type, fn, opts) {
        if (type === 'wheel' && opts && typeof opts === 'object') {
          return rawDocAdd(type, fn, { capture: Boolean(opts.capture), passive: true });
        }
        return rawDocAdd(type, fn, opts);
      };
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

    // 1. 唤起面板校验 v1.1.2 标题与工具栏
    const panelState = await evalIso(`(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { altKey: true, shiftKey: true, code: 'KeyS', key: 'S', bubbles: true, cancelable: true }));
      const host = document.querySelector('[data-ag-harness="root"]');
      const sr = host.shadowRoot;
      const title = sr.querySelector('.ag-title')?.textContent || '';
      const panelVisible = !sr.querySelector('.ag-panel')?.classList.contains('ag-hidden');
      return { title, panelVisible };
    })()`);
    assert.equal(panelState.panelVisible, true, 'Alt+Shift+S 必须打开面板');
    assert.match(panelState.title, /v1\.(1\.[2-9]|[2-9]\.\d+)/, '面板标题版本应 >= v1.1.2');

    // 2. 验证拾取态：普通滚轮放行、Shift 预热提示、多目标双绑去重、Shift 冻结防大位移手抖、48px 锚点、display:contents 包裹盒
    const pickerNavResult = await evalIso(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const host = document.querySelector('[data-ag-harness="root"]');
      const sr = host.shadowRoot;
      const findBtn = (text) => Array.from(sr.querySelectorAll('button')).find((b) => b.textContent === text);
      const box = sr.querySelector('.ag-highlight');
      const label = sr.querySelector('.ag-highlight-label');
      const selectorInput = sr.querySelector('input[aria-label="目标 CSS 选择器"]');

      // 开启拾取模式
      findBtn('拾取元素').click();

      const icon = document.querySelector('.icon-label');
      const r = icon.getBoundingClientRect();
      const cx = Math.round(r.left + r.width / 2);
      const cy = Math.round(r.top + r.height / 2);

      // 悬停到最内层 span.icon-label
      icon.dispatchEvent(new MouseEvent('mousemove', { clientX: cx, clientY: cy, bubbles: true, composed: true }));
      const labelInitial = label.textContent;
      const lockedClassInitial = box.classList.contains('ag-highlight-locked');

      // 单按 Shift 键预热：胶囊应立刻显示 [Shift已就绪·请滚轮]
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', shiftKey: true, bubbles: true, cancelable: true }));
      const labelShiftPrewarm = label.textContent;
      const shiftClassActive = box.classList.contains('ag-highlight-shift');
      document.body.dispatchEvent(new KeyboardEvent('keyup', { key: 'Shift', shiftKey: false, bubbles: true, cancelable: true }));

      // 普通滚轮（未按 Shift）：必须完全放行给网页滚动，不得 preventDefault，也不得切换层级
      const plainWheelEv = new WheelEvent('wheel', { deltaY: -100, shiftKey: false, clientX: cx, clientY: cy, bubbles: true, cancelable: true, composed: true });
      icon.dispatchEvent(plainWheelEv);
      const plainWheelPrevented = plainWheelEv.defaultPrevented;
      const labelAfterPlainWheel = label.textContent;

      // Shift + 触控板微弱滚动 deltaY=-10（低于 20 阈值）：阻止页面滚动但不误跳层级
      const tinyShiftWheelEv = new WheelEvent('wheel', { deltaY: -10, shiftKey: true, clientX: cx, clientY: cy, bubbles: true, cancelable: true, composed: true });
      icon.dispatchEvent(tinyShiftWheelEv);
      const labelAfterTinyWheel = label.textContent;

      // Shift + 垂直滚轮向上（deltaY=-100）：多目标绑定去重后必须只走 1 层到 [↑1] button.action-btn
      const shiftWheelUp1 = new WheelEvent('wheel', { deltaY: -100, shiftKey: true, clientX: cx, clientY: cy, bubbles: true, cancelable: true, composed: true });
      icon.dispatchEvent(shiftWheelUp1);
      const shiftWheelUp1Prevented = shiftWheelUp1.defaultPrevented;
      const labelAfterShiftUp1 = label.textContent;
      const lockedClassAfterShiftUp1 = box.classList.contains('ag-highlight-locked');

      // 模拟 Windows Chrome Shift+滚轮自动转为 deltaX=-100, deltaY=0：button.action-btn -> div.header
      await sleep(60);
      const winShiftWheelUp2 = new WheelEvent('wheel', { deltaX: -100, deltaY: 0, shiftKey: true, clientX: cx, clientY: cy, bubbles: true, cancelable: true, composed: true });
      icon.dispatchEvent(winShiftWheelUp2);
      const labelAfterWinDeltaXUp2 = label.textContent;

      // 真机手抖场景：按住 Shift 期间鼠标突然大幅移开 90px 到 card-2 上，绝不能冲掉橙色 div.header 层级
      const card2 = document.querySelector('.card-2');
      const r2 = card2.getBoundingClientRect();
      card2.dispatchEvent(new MouseEvent('mousemove', { clientX: cx + 90, clientY: cy, shiftKey: true, bubbles: true, composed: true }));
      const labelDuringShiftJitter = label.textContent;
      const lockedDuringShiftJitter = box.classList.contains('ag-highlight-locked');

      // 模拟 Windows Chrome Shift+向下滚轮 deltaX=+100, deltaY=0：沿 childTrail 精准退回 button.action-btn
      await sleep(60);
      card2.dispatchEvent(new WheelEvent('wheel', { deltaX: 100, deltaY: 0, shiftKey: true, clientX: cx + 90, clientY: cy, bubbles: true, cancelable: true, composed: true }));
      const labelAfterWinDeltaXDown1 = label.textContent;

      // 模拟按行模式 deltaMode=1, deltaX=-3, shiftKey=true：归一化后 1 格步进回 div.header
      await sleep(60);
      card2.dispatchEvent(new WheelEvent('wheel', { deltaX: -3, deltaY: 0, deltaMode: 1, shiftKey: true, clientX: cx + 90, clientY: cy, bubbles: true, cancelable: true, composed: true }));
      const labelAfterLineModeUp = label.textContent;

      // 松开 Shift 后在锚点 35px (< 48px) 内晃动，仍保持橙色锁定态
      card2.dispatchEvent(new MouseEvent('mousemove', { clientX: cx + 90 + 25, clientY: cy + 20, shiftKey: false, bubbles: true, composed: true }));
      const labelAfterMediumJitter = label.textContent;

      // 松开 Shift 后主动移开锚点 80px (>= 48px) 到 card-2 上：恢复正常跟随蓝色态
      card2.dispatchEvent(new MouseEvent('mousemove', { clientX: Math.round(r2.left + 10), clientY: Math.round(r2.top + 10), shiftKey: false, bubbles: true, composed: true }));
      const labelAfterMoveAway = label.textContent;
      const lockedAfterMoveAway = box.classList.contains('ag-highlight-locked');

      // 移回 icon 并用 ArrowUp 向上到 display: contents 的 #contents-wrapper，校验有效包围盒宽高
      icon.dispatchEvent(new MouseEvent('mousemove', { clientX: cx, clientY: cy, bubbles: true, composed: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const labelAtCard = label.textContent;

      // ArrowRight 切到同级兄弟 div.card-2，再 ArrowLeft 切回 div.card
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      const labelAtSibling = label.textContent;
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));

      // 继续 ArrowUp 两次：div.card -> #shelf -> #contents-wrapper (display: contents)
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const labelAtContents = label.textContent;
      const contentsBoxWidth = parseFloat(box.style.width) || 0;
      const contentsBoxHeight = parseFloat(box.style.height) || 0;

      // ArrowDown 退两步回 div.card，按 Enter 锁定
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      const lockedSelector = selectorInput.value;

      // 面板内点击 ↑ 父级 -> #shelf，再点击 ↓ 子级 -> 回到 primary-card
      findBtn('↑ 父级').click();
      const selectorAfterPanelUp = selectorInput.value;
      findBtn('↓ 子级').click();
      const selectorAfterPanelDown = selectorInput.value;

      return {
        labelInitial,
        lockedClassInitial,
        labelShiftPrewarm,
        shiftClassActive,
        plainWheelPrevented,
        labelAfterPlainWheel,
        labelAfterTinyWheel,
        shiftWheelUp1Prevented,
        labelAfterShiftUp1,
        lockedClassAfterShiftUp1,
        labelAfterWinDeltaXUp2,
        labelDuringShiftJitter,
        lockedDuringShiftJitter,
        labelAfterWinDeltaXDown1,
        labelAfterLineModeUp,
        labelAfterMediumJitter,
        labelAfterMoveAway,
        lockedAfterMoveAway,
        labelAtCard,
        labelAtSibling,
        labelAtContents,
        contentsBoxWidth,
        contentsBoxHeight,
        lockedSelector,
        selectorAfterPanelUp,
        selectorAfterPanelDown,
      };
    })()`);

    assert.match(pickerNavResult.labelInitial, /^span\.icon-label/, '初始高亮应为最内层 span.icon-label');
    assert.equal(pickerNavResult.lockedClassInitial, false, '初始悬停高亮框应为普通蓝色态');
    assert.match(pickerNavResult.labelShiftPrewarm, /^\[Shift已就绪·请滚轮\] /, '按住 Shift 时胶囊应立刻出现预热提示');
    assert.equal(pickerNavResult.shiftClassActive, true, '按住 Shift 时高亮框应激活预热态');
    assert.equal(pickerNavResult.plainWheelPrevented, false, '未按 Shift 的普通滚轮必须完全放行给网页滚动');
    assert.equal(pickerNavResult.labelAfterPlainWheel, pickerNavResult.labelInitial, '普通滚轮绝不能误切层级');
    assert.equal(pickerNavResult.labelAfterTinyWheel, pickerNavResult.labelInitial, '微弱触控板 deltaY=-10 不应误跳层级');
    assert.equal(pickerNavResult.shiftWheelUp1Prevented, true, '即便 document.addEventListener 被 Proxy 降级为 passive:true，原生绑定的 Shift+滚轮仍必须成功 preventDefault');
    assert.match(pickerNavResult.labelAfterShiftUp1, /^\[↑1\] button\.action-btn/, '多目标去重后 Shift+向上滚轮 1 次必须只走 1 层到 button.action-btn');
    assert.equal(pickerNavResult.lockedClassAfterShiftUp1, true, '切换层级后高亮框必须切为橙色锁定态');
    assert.match(pickerNavResult.labelAfterWinDeltaXUp2, /^\[↑2\] div\.header/, 'Windows Shift+滚轮转换后的 deltaX=-100 必须正确上升到 div.header');
    assert.equal(pickerNavResult.labelDuringShiftJitter, pickerNavResult.labelAfterWinDeltaXUp2, '按住 Shift 期间手抖移开 90px 绝不能重置当前层级');
    assert.equal(pickerNavResult.lockedDuringShiftJitter, true, '按住 Shift 期间必须始终保持橙色锁定态');
    assert.match(pickerNavResult.labelAfterWinDeltaXDown1, /^\[↑1\] button\.action-btn/, 'Windows Shift+向下 deltaX=+100 必须精准退回 button.action-btn');
    assert.match(pickerNavResult.labelAfterLineModeUp, /^\[↑2\] div\.header/, 'deltaMode=1 按行滚轮归一化后应 1 格上升到 div.header');
    assert.equal(pickerNavResult.labelAfterMediumJitter, pickerNavResult.labelAfterLineModeUp, '松开 Shift 后在 48px 锚点半径内的 32px 晃动绝不能重置当前层级选择');
    assert.match(pickerNavResult.labelAfterMoveAway, /^div\.card-2/, '松开 Shift 后主动移开 >=48px 命中新元素应恢复蓝色跟随');
    assert.equal(pickerNavResult.lockedAfterMoveAway, false, '恢复跟随新元素后应取消橙色锁定态');
    assert.match(pickerNavResult.labelAtCard, /^\[↑3\] div\.card/, 'ArrowUp 三次应到达 div.card');
    assert.match(pickerNavResult.labelAtSibling, /^\[↑3\] div\.card-2/, 'ArrowRight 应切到兄弟容器 div.card-2');
    assert.match(pickerNavResult.labelAtContents, /^\[↑5\] div#contents-wrapper/, '应可继续上升选中 display: contents 外层容器');
    assert.ok(pickerNavResult.contentsBoxWidth > 100 && pickerNavResult.contentsBoxHeight > 40, 'display: contents 外层容器必须聚合子孙可见包围盒，绝不能缩成 2x2');
    assert.equal(pickerNavResult.lockedSelector, 'div[data-testid="primary-card"]', 'Enter 应锁定 div.card');
    assert.equal(pickerNavResult.selectorAfterPanelUp, '#shelf', '面板 ↑ 父级应切到 #shelf');
    assert.equal(pickerNavResult.selectorAfterPanelDown, 'div[data-testid="primary-card"]', '面板 ↓ 子级应沿路径退回 primary-card');

      // 3. 验证 Shadow DOM 穿越向上到 host 再向下退回
    const shadowNavResult = await evalIso(`(() => {
      const host = document.querySelector('[data-ag-harness="root"]');
      const sr = host.shadowRoot;
      const findBtn = (text) => Array.from(sr.querySelectorAll('button')).find((b) => b.textContent === text);
      const label = sr.querySelector('.ag-highlight-label');
      const selectorInput = sr.querySelector('input[aria-label="目标 CSS 选择器"]');

      findBtn('清空')?.click();
      findBtn('拾取元素').click();
      const shHost = document.getElementById('shadow-host');
      const shBtn = shHost.shadowRoot.querySelector('.shadow-btn');
      const r = shBtn.getBoundingClientRect();
      shBtn.dispatchEvent(new MouseEvent('mousemove', { clientX: r.left + 5, clientY: r.top + 5, bubbles: true, composed: true }));

      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const atShadowWrap = label.textContent;
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      const atShadowHost = label.textContent;
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return { atShadowWrap, atShadowHost, lockedShadowSel: selectorInput.value };
    })()`);
    assert.match(shadowNavResult.atShadowWrap, /^\[↑1\] div\.shadow-wrap/, 'Shadow 内第一次 ArrowUp 应到 div.shadow-wrap');
    assert.match(shadowNavResult.atShadowHost, /^\[↑2\] div#shadow-host/, 'Shadow 内第二次 ArrowUp 必须穿越 ShadowRoot 到达 #shadow-host');
    assert.equal(shadowNavResult.lockedShadowSel, 'div.shadow-wrap', 'ArrowDown 后 Enter 应锁定 div.shadow-wrap');

    // 4. 验证可选「附带局部计算样式」：第 1 轮不勾选，第 2 轮勾选且不污染 aiSummaryInput，第 3 轮 Console 逃生口带样式
    const submitResult = await evalIso(`(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      const host = document.querySelector('[data-ag-harness="root"]');
      const sr = host.shadowRoot;
      const findBtn = (text) => Array.from(sr.querySelectorAll('button')).find((b) => b.textContent === text);
      const selectorInput = sr.querySelector('input[aria-label="目标 CSS 选择器"]');
      const aiInput = sr.querySelector('textarea[aria-label="DevTools AI 分析摘要"]');
      const goalInput = sr.querySelector('textarea[aria-label="本轮需求或追问"]');
      const styleCheck = sr.querySelector('input[aria-label="附带局部计算样式"]');
      const stylePreview = sr.querySelector('.ag-style-preview');
      const submitBtn = sr.querySelector('.ag-btn-primary');

      // 第 1 轮：不勾选附带样式，提交刚才锁定的 Shadow DOM 内元素
      goalInput.value = '第1轮：测试不附带计算样式';
      submitBtn.click();
      await sleep(250);

      // 第 2 轮：选中 #shelf，勾选附带局部计算样式并填写自定义 AI 摘要
      selectorInput.value = '#shelf';
      selectorInput.dispatchEvent(new Event('input', { bubbles: true }));
      styleCheck.checked = true;
      styleCheck.dispatchEvent(new Event('change', { bubbles: true }));
      const previewText = stylePreview.textContent;
      const previewVisible = !stylePreview.classList.contains('ag-hidden');

      aiInput.value = '手工粘贴的 DevTools AI 分析结论';
      goalInput.value = '第2轮：测试附带计算样式';
      submitBtn.click();
      await sleep(250);
      const aiInputAfterSubmit = aiInput.value;

      // 第 3 轮：通过 Console 逃生口 __agBridge.pushSpec 带 includeComputedStyles: true
      await window.__agBridge.pushSpec({
        el: document.querySelector('.action-btn'),
        includeComputedStyles: true,
        userGoal: '第3轮：Console逃生口附带计算样式',
      });

      return { previewText, previewVisible, aiInputAfterSubmit };
    })()`);

    assert.equal(submitResult.previewVisible, true, '勾选附带局部计算样式后应展示预览条');
    assert.match(submitResult.previewText, /\[ComputedStyle\].*display=flex.*gap=12px/, '预览条应提取到真实 flex 与 gap 样式');
    assert.equal(submitResult.aiInputAfterSubmit, '手工粘贴的 DevTools AI 分析结论', '提交后不得向 AI 摘要文本框写入污染文本');

    // 读取 bridge 落盘的 latest_spec.json 校验 3 轮数据契约（且 bridge.mjs 零改动）
    const specRes = await requestBridge({
      port: bridge.port,
      method: 'GET',
      path: '/api/spec',
      token: bridge.token,
    });
    assert.equal(specRes.statusCode, 200);
    const turns = specRes.json.turns;
    assert.equal(turns.length, 3, '应累计 3 轮同会话 turns');

    // Turn 1: 未勾选样式，且 composedPath 保留 ShadowRoot 穿透标记
    assert.equal(turns[0].devtoolsAiSummary.includes('[ComputedStyle]'), false, '未勾选样式时绝不能附带 [ComputedStyle]');
    assert.ok(
      Array.isArray(turns[0].composedPath) && turns[0].composedPath.some((p) => p.includes('::shadow-root')),
      'Shadow DOM 元素的 composedPath 必须保留 ::shadow-root 标记'
    );

    // Turn 2: 勾选样式，合并到 devtoolsAiSummary 且总长 ≤ 1500
    assert.match(turns[1].devtoolsAiSummary, /^手工粘贴的 DevTools AI 分析结论\n\[ComputedStyle\] rect=.*display=flex.*gap=12px/);
    assert.ok(turns[1].devtoolsAiSummary.length <= 1500, '合并后的 devtoolsAiSummary 不得超过 1500 字符上限');

    // Turn 3: Console 逃生口支持 includeComputedStyles（flex 子项按 CSS 规范 blockify 为 display=flex）
    assert.equal(turns[2].source, 'devtools-console');
    assert.match(turns[2].devtoolsAiSummary, /^\[ComputedStyle\] rect=.*display=flex.*padding=6px 12px.*font=14px/);

    // 5. 验证拾取时自动隐藏主面板 + 连续多选点击/反选 + 芯片切换微调/删除 + 提交多选 targets[]
    const multiPickResult = await evalIso(`(async () => {
      const host = document.querySelector('[data-ag-harness="root"]');
      const sr = host.shadowRoot;
      const findBtn = (text) => Array.from(sr.querySelectorAll('button')).find((b) => b.textContent === text);
      const panel = sr.querySelector('.ag-panel');
      const pickerBar = sr.querySelector('.ag-picker-bar');
      const selectorInput = sr.querySelector('input[aria-label="目标 CSS 选择器"]');
      const goalInput = sr.querySelector('textarea[aria-label="本轮需求或追问"]');
      const submitBtn = sr.querySelector('.ag-btn-primary');

      findBtn('清空')?.click();
      findBtn('拾取元素').click();
      const panelHiddenDuringPick = panel.classList.contains('ag-hidden');
      const pickerBarVisibleDuringPick = !pickerBar.classList.contains('ag-hidden');

      const card1 = document.querySelector('div[data-testid="primary-card"]');
      const card2 = document.querySelector('div[data-testid="sibling-card"]');
      const r1 = card1.getBoundingClientRect();
      const r2 = card2.getBoundingClientRect();

      // 点击第 1 个与第 2 个元素：必须保持拾取态并出现 2 个绿色已选框
      card1.dispatchEvent(new MouseEvent('mousemove', { clientX: r1.left + 8, clientY: r1.top + 8, bubbles: true, composed: true }));
      card1.dispatchEvent(new MouseEvent('click', { clientX: r1.left + 8, clientY: r1.top + 8, bubbles: true, cancelable: true, composed: true }));
      card2.dispatchEvent(new MouseEvent('mousemove', { clientX: r2.left + 8, clientY: r2.top + 8, bubbles: true, composed: true }));
      card2.dispatchEvent(new MouseEvent('click', { clientX: r2.left + 8, clientY: r2.top + 8, bubbles: true, cancelable: true, composed: true }));
      const selectedBoxCountAfterTwo = sr.querySelectorAll('.ag-selected-box').length;
      const doneTextAfterTwo = sr.querySelector('.ag-picker-bar-done')?.textContent || '';

      // 再次点击第 2 个元素取消选中 -> 变为 1 个，随后重新点回第 2 个 -> 2 个
      card2.dispatchEvent(new MouseEvent('click', { clientX: r2.left + 8, clientY: r2.top + 8, bubbles: true, cancelable: true, composed: true }));
      const selectedBoxCountAfterToggleOff = sr.querySelectorAll('.ag-selected-box').length;
      card2.dispatchEvent(new MouseEvent('click', { clientX: r2.left + 8, clientY: r2.top + 8, bubbles: true, cancelable: true, composed: true }));

      // 点击顶部「完成」按钮退出拾取并恢复主面板
      sr.querySelector('.ag-picker-bar-done').click();
      const panelVisibleAfterDone = !panel.classList.contains('ag-hidden');
      const pickerBarHiddenAfterDone = pickerBar.classList.contains('ag-hidden');
      const chips = Array.from(sr.querySelectorAll('.ag-selected-chip .ag-chip-label')).map((n) => n.textContent);

      // 选中第 1 个芯片微调 ↑ 父级 到 #shelf，再测移除与重新拾取提交
      sr.querySelectorAll('.ag-selected-chip .ag-chip-label')[0].click();
      findBtn('↑ 父级').click();
      const selectorAfterChipUp = selectorInput.value;

      // 删掉第 1 个芯片，然后把 #shadow-host 再加回来验证删除按钮有效
      sr.querySelectorAll('.ag-selected-chip .ag-chip-del')[0].click();
      const chipCountAfterDel = sr.querySelectorAll('.ag-selected-chip').length;
      findBtn('拾取元素').click();
      const shHost = document.getElementById('shadow-host');
      const srRect = shHost.getBoundingClientRect();
      shHost.dispatchEvent(new MouseEvent('mousemove', { clientX: srRect.left + 6, clientY: srRect.top + 6, bubbles: true, composed: true }));
      shHost.dispatchEvent(new MouseEvent('click', { clientX: srRect.left + 6, clientY: srRect.top + 6, bubbles: true, cancelable: true, composed: true }));
      sr.querySelector('.ag-picker-bar-done').click();

      goalInput.value = '第4轮：测试多选 targets[] 提交';
      submitBtn.click();
      await new Promise((r) => setTimeout(r, 250));

      return {
        panelHiddenDuringPick,
        pickerBarVisibleDuringPick,
        selectedBoxCountAfterTwo,
        doneTextAfterTwo,
        selectedBoxCountAfterToggleOff,
        panelVisibleAfterDone,
        pickerBarHiddenAfterDone,
        chips,
        selectorAfterChipUp,
        chipCountAfterDel,
      };
    })()`);

    assert.equal(multiPickResult.panelHiddenDuringPick, true, '拾取元素时必须自动隐藏主面板防止遮挡网页');
    assert.equal(multiPickResult.pickerBarVisibleDuringPick, true, '拾取元素时顶部悬浮控制条必须可见');
    assert.equal(multiPickResult.selectedBoxCountAfterTwo, 2, '连续点击 2 个元素后页面应保留 2 个常驻绿色选框');
    assert.equal(multiPickResult.doneTextAfterTwo, '完成 (2)');
    assert.equal(multiPickResult.selectedBoxCountAfterToggleOff, 1, '再次点击已选元素应取消选中');
    assert.equal(multiPickResult.panelVisibleAfterDone, true, '点击「完成」后必须恢复显示主面板');
    assert.equal(multiPickResult.pickerBarHiddenAfterDone, true, '退出拾取后顶部控制条必须隐藏');
    assert.equal(multiPickResult.chips.length, 2, '面板内应显示 2 个已选芯片');
    assert.equal(multiPickResult.selectorAfterChipUp, '#shelf, div[data-testid="sibling-card"]', '点击第1个芯片后 ↑ 父级 应仅调整该项');
    assert.equal(multiPickResult.chipCountAfterDel, 1, '点击芯片删除按钮应移除单项');

    const multiSpecRes = await requestBridge({
      port: bridge.port,
      method: 'GET',
      path: '/api/spec',
      token: bridge.token,
    });
    assert.equal(multiSpecRes.statusCode, 200);
    assert.equal(multiSpecRes.json.turns.length, 4);
    assert.equal(multiSpecRes.json.turns[3].targets?.length, 2, '多选提交必须写入 targets[] 数组');

    // 全程零 CSP / Trusted Types / 运行时异常
    assert.deepEqual(runtimeErrors, [], `严格 CSP + Trusted Types 下存在意外异常: ${runtimeErrors.join('; ')}`);

    console.log('[L2-VERIFY PASSED] 全部 35 项 L2 浮窗多选拾取（拾取隐藏面板/连续点选反选/芯片微调删除/targets[]提交/Shift+滚轮/ShadowDOM穿越/计算样式）断言通过，严格 CSP + Trusted Types 零报错！');
  } finally {
    if (cdp) cdp.close();
    if (chrome) chrome.kill();
    await targetSite.close().catch(() => {});
    await bridge.close().catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error('[L2-VERIFY FAILED]', err);
  process.exit(1);
});
