// ==UserScript==
// @name         Antigravity Browser & Script Bridge Harness
// @namespace    http://127.0.0.1:4317/
// @version      1.4.1
// @description  Chrome × Antigravity 通用浏览器交互桥接：支持非沙箱直接操作、油猴沙箱闭环、Playwright/网页脚本生成与元素多选采集
// @match        *://*/*
// @run-at       document-start
// @connect      127.0.0.1
// @connect      localhost
// @grant        GM_addStyle
// @grant        GM_addElement
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_deleteValue
// @grant        GM_xmlhttpRequest
// @grant        GM_setClipboard
// @grant        GM_openInTab
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  // 通过 http://127.0.0.1:4317/install/harness.user.js 安装时，服务端会自动替换此常量免去手动配对
  const PRECONFIGURED_TOKEN = '';
  const DEFAULT_BRIDGE_URL = 'http://127.0.0.1:4317';
  const HARNESS_VERSION = '1.4.1';

  const STORAGE_KEYS = {
    BRIDGE_URL: 'ag_bridge_url',
    TOKEN: 'ag_bridge_token',
    LAST_PRECONFIGURED_TOKEN: 'ag_last_preconfigured_token',
    LAST_CANDIDATE_ID: 'ag_last_candidate_id',
    PENDING_RELOAD_CANDIDATE: 'ag_pending_reload_candidate',
    AUTO_RUN: 'ag_l3_auto_run',
    MODEL: 'ag_l3_model',
    TASK_MODE: 'ag_l3_task_mode',
  };

  const DEFAULT_TASK_MODE = 'auto';
  const TASK_MODES = [
    { id: 'auto', label: '通用自动（AI 按需求路由）' },
    { id: 'direct', label: '直接操作浏览器（非沙箱）' },
    { id: 'userscript', label: '油猴脚本（沙箱闭环）' },
    { id: 'script', label: '网页脚本（Playwright / 其他）' },
  ];

  const DEFAULT_ORCHESTRATOR_MODEL = 'orchestrator:gemini-4-neon-high';
  const ORCHESTRATOR_MODELS = [
    { id: 'orchestrator:gemini-4-neon-low', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (Low)' },
    { id: 'orchestrator:gemini-4-neon-medium', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (Medium)' },
    { id: 'orchestrator:gemini-4-neon-high', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (High)' },
    { id: 'orchestrator:gemini-4-neon-xhigh', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (Extra)' },
    { id: 'orchestrator:gemini-4-carbon-low', group: 'Gemini 4 Carbon', label: 'Orchestrator · Gemini 4 Carbon (Low)' },
    { id: 'orchestrator:gemini-4-carbon-medium', group: 'Gemini 4 Carbon', label: 'Orchestrator · Gemini 4 Carbon (Medium)' },
    { id: 'orchestrator:gemini-4-carbon-high', group: 'Gemini 4 Carbon', label: 'Orchestrator · Gemini 4 Carbon (High)' },
    { id: 'orchestrator:claude-opus-5-5-low', group: 'Claude Opus 5.5', label: 'Orchestrator · Claude Opus 5.5 (Low)' },
    { id: 'orchestrator:claude-opus-5-5-medium', group: 'Claude Opus 5.5', label: 'Orchestrator · Claude Opus 5.5 (Medium)' },
    { id: 'orchestrator:claude-opus-5-5-high', group: 'Claude Opus 5.5', label: 'Orchestrator · Claude Opus 5.5 (High)' },
  ];

  const pageWindow = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
  const isIframe = window !== window.top;

  /** 安全封装 GM 存储读写，兼容不同油猴管理器环境 */
  function gmGet(key, fallback = '') {
    try {
      return typeof GM_getValue === 'function' ? GM_getValue(key, fallback) : fallback;
    } catch {
      return fallback;
    }
  }

  function gmSet(key, value) {
    try {
      if (typeof GM_setValue === 'function') GM_setValue(key, value);
    } catch {
      // 忽略极端隐私沙箱写入异常
    }
  }

  function gmDel(key) {
    try {
      if (typeof GM_deleteValue === 'function') GM_deleteValue(key);
    } catch {
      // 忽略删除异常
    }
  }

  // 若通过 /install/harness.user.js 重新安装带入了新 Token，则自动同步更新本地存储
  if (PRECONFIGURED_TOKEN && gmGet(STORAGE_KEYS.LAST_PRECONFIGURED_TOKEN, '') !== PRECONFIGURED_TOKEN) {
    gmSet(STORAGE_KEYS.TOKEN, PRECONFIGURED_TOKEN);
    gmSet(STORAGE_KEYS.LAST_PRECONFIGURED_TOKEN, PRECONFIGURED_TOKEN);
  }

  function getBridgeUrl() {
    return (gmGet(STORAGE_KEYS.BRIDGE_URL, DEFAULT_BRIDGE_URL) || DEFAULT_BRIDGE_URL).replace(/\/+$/, '');
  }

  function getBridgeToken() {
    return gmGet(STORAGE_KEYS.TOKEN, '') || PRECONFIGURED_TOKEN;
  }

  function getSelectedModel() {
    const saved = String(gmGet(STORAGE_KEYS.MODEL, DEFAULT_ORCHESTRATOR_MODEL) || '').trim();
    return ORCHESTRATOR_MODELS.some((m) => m.id === saved) ? saved : DEFAULT_ORCHESTRATOR_MODEL;
  }

  function getSelectedTaskMode() {
    const saved = String(gmGet(STORAGE_KEYS.TASK_MODE, DEFAULT_TASK_MODE) || '').trim();
    return TASK_MODES.some((m) => m.id === saved) ? saved : DEFAULT_TASK_MODE;
  }

  function clipText(val, maxLen) {
    const str = typeof val === 'string' ? val : String(val ?? '');
    return str.length <= maxLen ? str : `${str.slice(0, maxLen - 1)}…`;
  }

  function createSessionId() {
    const d = new Date();
    const ymd = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
    const rand = Math.random().toString(16).slice(2, 6);
    return `sess-${ymd}-${rand}`;
  }

  /**
   * 统一走 GM_xmlhttpRequest 访问本地 127.0.0.1 中转服务
   * 彻底绕过目标网页 Content-Security-Policy (connect-src) 与 HTTPS 混合内容拦截
   */
  function bridgeRequest(method, apiPath, bodyObj, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const token = getBridgeToken();
      if (!token) {
        reject(new Error('未配置 X-Bridge-Token，请在 Alt+Shift+S 面板中填入或通过 /install/harness.user.js 安装'));
        return;
      }
      const url = `${getBridgeUrl()}${apiPath}`;
      const headers = {
        'X-Bridge-Token': token,
      };
      let data;
      if (bodyObj !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        data = JSON.stringify(bodyObj);
      }

      GM_xmlhttpRequest({
        method,
        url,
        headers,
        data,
        timeout: timeoutMs,
        onload(resp) {
          let json = null;
          try {
            json = resp.responseText ? JSON.parse(resp.responseText) : null;
          } catch {
            json = null;
          }
          resolve({
            status: resp.status,
            text: resp.responseText || '',
            json,
          });
        },
        onerror() {
          reject(new Error(`连接本地 Bridge 失败 (${url})`));
        },
        ontimeout() {
          reject(new Error(`请求本地 Bridge 超时 (${timeoutMs}ms)`));
        },
      });
    });
  }

  // ==================== CSS 选择器与 DOM 摘要提取 ====================

  function cssEscapeIdent(str) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
      return CSS.escape(str);
    }
    return String(str).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
  }

  /** 为单个元素生成高区分度局部选择器片段 */
  function buildSegment(el) {
    const tag = el.tagName.toLowerCase();
    if (el.id && !/^\d/.test(el.id) && el.id.length <= 48) {
      const escapedId = `#${cssEscapeIdent(el.id)}`;
      const root = el.getRootNode?.() || document;
      if (root.querySelectorAll && root.querySelectorAll(escapedId).length === 1) {
        return { selector: escapedId, unique: true };
      }
    }

    for (const attr of ['data-testid', 'data-test-id', 'data-qa', 'name', 'aria-label']) {
      const val = el.getAttribute(attr);
      if (val && val.length <= 48 && !/["\\\n\r]/.test(val)) {
        const candidate = `${tag}[${attr}="${val}"]`;
        const root = el.getRootNode?.() || document;
        if (root.querySelectorAll && root.querySelectorAll(candidate).length === 1) {
          return { selector: candidate, unique: true };
        }
      }
    }

    const stableClasses = Array.from(el.classList || [])
      .filter((c) => c && c.length <= 36 && !/^(active|hover|focus|selected|open|js-)/.test(c))
      .slice(0, 2)
      .map((c) => `.${cssEscapeIdent(c)}`)
      .join('');

    let segment = `${tag}${stableClasses}`;
    const parent = el.parentElement;
    if (parent) {
      const sameTagSiblings = Array.from(parent.children).filter((ch) => ch.tagName === el.tagName);
      if (sameTagSiblings.length > 1) {
        const idx = sameTagSiblings.indexOf(el) + 1;
        segment += `:nth-of-type(${idx})`;
      }
    }
    return { selector: segment, unique: false };
  }

  /** 生成短小稳健的目标 CSS 选择器（兼容 ShadowRoot 内部局部定位） */
  function computeSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    const parts = [];
    let cur = el;
    const root = el.getRootNode?.() || document;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 5; depth += 1) {
      if (cur === document.documentElement) {
        parts.unshift('html');
        break;
      }
      const { selector, unique } = buildSegment(cur);
      parts.unshift(selector);
      const joined = parts.join(' > ');
      try {
        if (unique || (root.querySelectorAll && root.querySelectorAll(joined).length === 1)) {
          return joined;
        }
      } catch {
        // 忽略特殊伪类异常继续向上拼接
      }
      if (cur === document.body) break;
      cur = cur.parentElement;
    }
    return parts.join(' > ');
  }

  /** 跨沙箱安全判断节点是否为 ShadowRoot */
  function isShadowRootNode(node) {
    return Boolean(node && node.nodeType === 11 && node.host);
  }

  /** 记录 composedPath，显式标注 ShadowDOM 穿越边界（护栏 4） */
  function extractComposedPathSummary(pathNodes) {
    const summary = [];
    for (const node of pathNodes) {
      if (!node) continue;
      if (node.nodeType === 1) {
        if (node.hasAttribute?.('data-ag-harness')) continue;
        const tag = node.tagName.toLowerCase();
        const idPart = node.id ? `#${clipText(node.id, 24)}` : '';
        const clsPart = node.classList?.length
          ? `.${Array.from(node.classList).slice(0, 2).join('.')}`
          : '';
        summary.push(clipText(`${tag}${idPart}${clsPart}`, 80));
      } else if (isShadowRootNode(node)) {
        summary.push(`::shadow-root(${clipText(computeSelector(node.host), 60)})`);
      }
      if (summary.length >= 10) break;
    }
    return summary;
  }

  /** 提取强裁剪 outerHTML 片段，剔除巨型 data:URI 节省 Token */
  function extractCleanSnippet(el) {
    if (!el || typeof el.outerHTML !== 'string') return '';
    const cleaned = el.outerHTML
      .replace(/data:[a-zA-Z0-9/+.-]+;base64,[a-zA-Z0-9+/=]{80,}/g, 'data:...base64_omitted...')
      .replace(/\s+/g, ' ')
      .trim();
    return clipText(cleaned, 1000);
  }

  const IGNORED_NAV_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'LINK', 'META', 'BR']);

  /** 判断节点是否为可拾取/可导航的业务页面元素 */
  function isNavigableElement(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.hasAttribute?.('data-ag-harness')) return false;
    if (IGNORED_NAV_TAGS.has(node.tagName)) return false;
    return true;
  }

  /** 获取有效可视包围盒，兼容 YouTube 等自定义组件 display:contents/inline 包裹父元素自身 0×0 的情况 */
  function getEffectiveElementRect(el) {
    const raw = el.getBoundingClientRect();
    if (raw.width > 0 || raw.height > 0) return raw;
    const queue = [];
    const pushChildren = (container) => {
      if (!container || !container.children) return;
      for (const ch of container.children) {
        if (ch && ch.nodeType === 1) queue.push(ch);
      }
    };
    pushChildren(el);
    if (el.shadowRoot) pushChildren(el.shadowRoot);
    let minL = Infinity;
    let minT = Infinity;
    let maxR = -Infinity;
    let maxB = -Infinity;
    let inspected = 0;
    while (queue.length > 0 && inspected < 40) {
      const cur = queue.shift();
      inspected += 1;
      const cr = cur.getBoundingClientRect();
      if (cr.width > 0 || cr.height > 0) {
        if (cr.left < minL) minL = cr.left;
        if (cr.top < minT) minT = cr.top;
        if (cr.right > maxR) maxR = cr.right;
        if (cr.bottom > maxB) maxB = cr.bottom;
      }
      pushChildren(cur);
      if (cur.shadowRoot) pushChildren(cur.shadowRoot);
    }
    if (minL < Infinity && maxR > -Infinity) {
      return {
        left: minL,
        top: minT,
        width: Math.max(0, maxR - minL),
        height: Math.max(0, maxB - minT),
      };
    }
    return raw;
  }

  /** 获取上级容器（支持自动穿越 ShadowRoot 边界到达 host，止步于 body/documentElement） */
  function getNavParent(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el === document.body || el === document.documentElement) return null;
    if (el.parentElement) {
      return isNavigableElement(el.parentElement) ? el.parentElement : null;
    }
    const root = el.getRootNode?.();
    if (isShadowRootNode(root) && isNavigableElement(root.host)) {
      return root.host;
    }
    return null;
  }

  /** 获取下级代表子节点（优先选有可见尺寸的元素，支持向下进入开放 ShadowRoot） */
  function getNavFirstChild(el) {
    if (!el || el.nodeType !== 1) return null;
    let candidates = Array.from(el.children || []).filter(isNavigableElement);
    if (candidates.length === 0 && el.shadowRoot) {
      candidates = Array.from(el.shadowRoot.children || []).filter(isNavigableElement);
    }
    if (candidates.length === 0) return null;
    const visible = candidates.find((ch) => {
      const r = getEffectiveElementRect(ch);
      return r.width > 0 || r.height > 0;
    });
    return visible || candidates[0];
  }

  /** 获取同级前/后兄弟元素 */
  function getNavSibling(el, delta) {
    if (!el || el.nodeType !== 1) return null;
    let cur = delta > 0 ? el.nextElementSibling : el.previousElementSibling;
    while (cur) {
      if (isNavigableElement(cur)) return cur;
      cur = delta > 0 ? cur.nextElementSibling : cur.previousElementSibling;
    }
    return null;
  }

  /** 由目标元素动态向上构建完整祖先与 ShadowRoot 穿越链路 */
  function buildComposedPathFromElement(el) {
    const nodes = [];
    let cur = el;
    while (cur && nodes.length < 24) {
      nodes.push(cur);
      if (cur === document.documentElement) break;
      if (cur.parentNode) {
        cur = cur.parentNode;
      } else if (isShadowRootNode(cur)) {
        cur = cur.host;
      } else {
        break;
      }
    }
    return nodes;
  }

  /** 提取高信号、低 Token 局部计算样式摘要（省略无意义默认值，总长 ≤ 380 字符） */
  function extractComputedStyleSummary(el) {
    if (!el || el.nodeType !== 1) return '';
    try {
      const cs = window.getComputedStyle(el);
      if (!cs) return '';
      const rect = getEffectiveElementRect(el);
      const parts = [
        `rect=${Math.round(rect.width)}x${Math.round(rect.height)}`,
        `display=${cs.display}`,
      ];
      if (cs.visibility && cs.visibility !== 'visible') parts.push(`visibility=${cs.visibility}`);
      if (cs.opacity && cs.opacity !== '1') parts.push(`opacity=${cs.opacity}`);
      if (cs.position) parts.push(`position=${cs.position}`);
      if (cs.zIndex && cs.zIndex !== 'auto') parts.push(`z-index=${cs.zIndex}`);
      if (cs.display.includes('flex')) {
        parts.push(`flex-direction=${cs.flexDirection}`);
        if (cs.gap && cs.gap !== 'normal' && cs.gap !== '0px') parts.push(`gap=${cs.gap}`);
      } else if (cs.display.includes('grid')) {
        if (cs.gridTemplateColumns && cs.gridTemplateColumns !== 'none') {
          parts.push(`grid-cols=${clipText(cs.gridTemplateColumns, 60)}`);
        }
        if (cs.gap && cs.gap !== 'normal' && cs.gap !== '0px') parts.push(`gap=${cs.gap}`);
      }
      if (cs.overflow && cs.overflow !== 'visible') parts.push(`overflow=${cs.overflow}`);
      if (cs.pointerEvents && cs.pointerEvents !== 'auto') parts.push(`pointer-events=${cs.pointerEvents}`);
      if (cs.margin && cs.margin !== '0px') parts.push(`margin=${cs.margin}`);
      if (cs.padding && cs.padding !== '0px') parts.push(`padding=${cs.padding}`);
      if (cs.fontSize) parts.push(`font=${cs.fontSize}/${cs.fontWeight || '400'}`);
      if (cs.color) parts.push(`color=${cs.color}`);
      if (cs.backgroundColor && cs.backgroundColor !== 'rgba(0, 0, 0, 0)' && cs.backgroundColor !== 'transparent') {
        parts.push(`bg=${cs.backgroundColor}`);
      }
      if (cs.borderRadius && cs.borderRadius !== '0px') parts.push(`radius=${cs.borderRadius}`);
      return clipText(parts.join('; '), 380);
    } catch {
      return '';
    }
  }

  /**
   * 合并用户摘要与可选局部计算样式，严格控制在 bridge.mjs 1500 字符裁剪上限内
   * ponytail: 复用 devtoolsAiSummary 附加 [ComputedStyle] 行以保持 bridge.mjs 零改动且免重启运行中服务；若后续需独立结构化字段再在 normalizeTurn 增加 computedStyles 白名单
   */
  function mergeAiSummaryWithStyles(summary, styleText) {
    const cleanSummary = String(summary ?? '').trim();
    const cleanStyle = String(styleText ?? '').trim();
    if (!cleanStyle) return cleanSummary;
    const styleLine = `[ComputedStyle] ${clipText(cleanStyle, 380)}`;
    if (!cleanSummary) return styleLine;
    const maxSummaryLen = Math.max(0, 1500 - styleLine.length - 1);
    return `${clipText(cleanSummary, maxSummaryLen)}\n${styleLine}`;
  }

  /** 格式化高亮悬浮胶囊标签：[↑层数] tag#id.cls (宽×高) */
  function formatElementBadge(el, depthOffset = 0, showHint = true, shiftHeld = false) {
    if (!el || el.nodeType !== 1) return '';
    const tag = el.tagName.toLowerCase();
    const idPart = el.id ? `#${clipText(el.id, 22)}` : '';
    const clsPart = el.classList?.length
      ? `.${Array.from(el.classList).slice(0, 2).map((c) => clipText(c, 22)).join('.')}`
      : '';
    const rect = getEffectiveElementRect(el);
    const sizeText = `${Math.round(rect.width)}×${Math.round(rect.height)}`;
    let levelPrefix = '';
    if (depthOffset > 0) {
      levelPrefix = `[↑${depthOffset}] `;
    } else if (depthOffset < 0) {
      levelPrefix = `[↓${Math.abs(depthOffset)}] `;
    } else if (showHint && shiftHeld) {
      levelPrefix = '[Shift已就绪·请滚轮] ';
    }
    const hintText = showHint ? ' · 点击多选 · Shift+滚轮/↑↓切层级 · Enter完成' : '';
    return `${levelPrefix}${tag}${idPart}${clsPart} (${sizeText})${hintText}`;
  }

  // ==================== 真实油猴沙箱执行、清理与异常窗口捕获 ====================

  const TAB_SESSION_KEY = 'ag_tab_session_id';

  function loadTabSessionId() {
    try {
      const saved = sessionStorage.getItem(TAB_SESSION_KEY);
      if (saved && saved.trim()) return saved.trim();
    } catch {
      // 忽略极端沙箱禁止访问 sessionStorage 的场景
    }
    return createSessionId();
  }

  function saveTabSessionId(id) {
    try {
      if (id) sessionStorage.setItem(TAB_SESSION_KEY, id);
    } catch {
      // 忽略存储异常
    }
  }

  let lastKnownTargetSelector = '';
  let activeSessionId = loadTabSessionId();
  saveTabSessionId(activeSessionId);
  let statusUpdateHook = null;
  let sandboxCleanupFn = null;

  function notifyStatus(msg, isError = false) {
    if (typeof statusUpdateHook === 'function') {
      statusUpdateHook(msg, isError);
    }
  }

  /** 热重跑前清理上一轮业务脚本副作用（钩子 + [data-ag-task] 节点与样式） */
  function runSandboxCleanup() {
    if (typeof sandboxCleanupFn === 'function') {
      try {
        sandboxCleanupFn();
      } catch {
        // 忽略清理钩子内部错误
      }
      sandboxCleanupFn = null;
    }
    if (typeof pageWindow.__agCleanup === 'function') {
      try {
        pageWindow.__agCleanup();
      } catch {
        // 忽略页面级清理钩子内部错误
      }
      try {
        delete pageWindow.__agCleanup;
      } catch {
        pageWindow.__agCleanup = undefined;
      }
    }
    if (window !== pageWindow && typeof window.__agCleanup === 'function') {
      try {
        window.__agCleanup();
      } catch {
        // 忽略沙箱级清理钩子错误
      }
      window.__agCleanup = undefined;
    }
    const staleNodes = document.querySelectorAll('[data-ag-task]');
    for (const node of staleNodes) {
      node.remove();
    }
  }

  let cachedTrustedPolicy;

  /** 将动态脚本字符串包装为 TrustedScript，穿透 YouTube/Google 等站点的 require-trusted-types-for 'script' */
  function toTrustedScript(codeStr) {
    const tt = window.trustedTypes || pageWindow.trustedTypes;
    if (!tt) return codeStr;
    if (cachedTrustedPolicy === undefined) {
      cachedTrustedPolicy = null;
      if (typeof tt.createPolicy === 'function') {
        for (const name of ['ag#sandbox', 'antigravity-harness', 'default']) {
          try {
            cachedTrustedPolicy = tt.createPolicy(name, { createScript: (s) => s });
            break;
          } catch {
            // 若站点限制了自定义策略名或 default 已存在，继续尝试备选名
          }
        }
      }
      if (!cachedTrustedPolicy && tt.defaultPolicy && typeof tt.defaultPolicy.createScript === 'function') {
        cachedTrustedPolicy = tt.defaultPolicy;
      }
    }
    if (cachedTrustedPolicy) {
      try {
        return cachedTrustedPolicy.createScript(codeStr);
      } catch {
        return codeStr;
      }
    }
    return codeStr;
  }

  /** 使用 indirect eval + TrustedScript 编译沙箱异步函数；若站点禁用了 unsafe-eval 则回退 GM_addElement */
  function evalAsyncWrapper(paramNames, bodySource) {
    const wrapped = `(async function(${paramNames.join(', ')}) {\n'use strict';\n${bodySource}\n})`;
    try {
      return (0, eval)(toTrustedScript(wrapped));
    } catch (evalErr) {
      // ponytail: 若站点同时禁用了 script-src 'unsafe-eval'（如 GitHub），回退用 Tampermonkey 特权 GM_addElement 注入同步脚本提取函数引用
      if (!(evalErr instanceof SyntaxError) && typeof GM_addElement === 'function') {
        const cbKey = `__ag_fn_${Math.random().toString(36).slice(2)}`;
        let compiled = null;
        try {
          const scriptNode = GM_addElement(document.head || document.documentElement, 'script', {
            textContent: `window[${JSON.stringify(cbKey)}] = ${wrapped};`,
          });
          if (scriptNode && typeof scriptNode.remove === 'function') scriptNode.remove();
          compiled = pageWindow[cbKey];
        } finally {
          try {
            delete pageWindow[cbKey];
          } catch {
            pageWindow[cbKey] = undefined;
          }
        }
        if (typeof compiled === 'function') return compiled;
      }
      throw evalErr;
    }
  }

  /**
   * 智能编译动态代码片段（兼容单行无 return 表达式与多语句/await 函数体）
   */
  function compileSandboxFn(paramNames, code, preferExpression = false) {
    const looksLikeStatements = /^\s*(const|let|var|if|for|while|try|switch|return|throw)\b/.test(code);
    if (preferExpression && !looksLikeStatements) {
      try {
        return evalAsyncWrapper(paramNames, `return (\n${code}\n);`);
      } catch (err) {
        if (err instanceof SyntaxError) {
          return evalAsyncWrapper(paramNames, `${code}`);
        }
        throw err;
      }
    }
    return evalAsyncWrapper(paramNames, `${code}`);
  }

  /** 等待目标 runAt DOM 生命周期就绪 */
  function waitForRunAtStage(runAt) {
    if (runAt === 'document-start') return Promise.resolve();
    if (runAt === 'document-end') {
      if (document.readyState === 'interactive' || document.readyState === 'complete') {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        window.addEventListener('DOMContentLoaded', () => resolve(), { once: true });
      });
    }
    // document-idle
    if (document.readyState === 'complete') return Promise.resolve();
    return new Promise((resolve) => {
      window.addEventListener('load', () => resolve(), { once: true });
    });
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /** 序列化探针输出 */
  function formatProbeValue(val) {
    if (val === undefined) return 'undefined';
    if (val === null) return 'null';
    if (typeof val === 'string') return clipText(val, 1500);
    if (typeof Element !== 'undefined' && val instanceof Element) {
      return clipText(val.outerHTML, 1500);
    }
    if (typeof NodeList !== 'undefined' && val instanceof NodeList) {
      return clipText(
        JSON.stringify(Array.from(val).slice(0, 20).map((n) => (n.outerHTML ? clipText(n.outerHTML, 200) : String(n)))),
        1500
      );
    }
    try {
      return clipText(JSON.stringify(val, null, 2), 1500);
    } catch {
      return clipText(String(val), 1500);
    }
  }

  /**
   * 执行单次候选包（mode = "probe" | "run"）并回传 latest_result.json
   */
  async function executeCandidate(candidate, options = { fromReloadCache: false }) {
    const {
      candidateId,
      sessionId,
      round = 1,
      mode = 'run',
      runAt = 'document-idle',
      cleanupMode = 'hook',
      timeoutMs = 3000,
      scriptCode = '',
      verifyCode = '',
    } = candidate;

    // 若需要 document-start 抢先注入或重度污染刷新重跑，且当前不是刚重载回来的缓存周期，则写入 GM 缓存并刷新
    if (
      mode === 'run' &&
      !options.fromReloadCache &&
      (cleanupMode === 'reload' || (runAt === 'document-start' && document.readyState !== 'loading'))
    ) {
      gmSet(STORAGE_KEYS.LAST_CANDIDATE_ID, candidateId);
      gmSet(STORAGE_KEYS.PENDING_RELOAD_CANDIDATE, JSON.stringify(candidate));
      location.reload();
      return;
    }

    await waitForRunAtStage(runAt);

    if (mode === 'run') {
      runSandboxCleanup();
    }

    const runtimeExceptions = [];
    const consoleErrors = [];

    // 护栏 3：仅在候选脚本执行与断言轮询窗口期内捕获异常与 console.error
    const onWindowError = (ev) => {
      const msg = ev?.error?.stack || ev?.message || String(ev);
      runtimeExceptions.push(clipText(msg, 500));
    };
    const onUnhandledRejection = (ev) => {
      const reason = ev?.reason?.stack || ev?.reason?.message || String(ev?.reason ?? 'UnhandledRejection');
      runtimeExceptions.push(clipText(reason, 500));
    };

    const origWinConsoleError = console.error;
    const origPageConsoleError = pageWindow.console?.error;
    const recordConsoleError = (...args) => {
      const text = args
        .map((a) => {
          if (a instanceof Error) return a.stack || a.message;
          if (typeof a === 'object' && a !== null) {
            try {
              return JSON.stringify(a);
            } catch {
              return String(a);
            }
          }
          return String(a);
        })
        .join(' ');
      consoleErrors.push(clipText(text, 500));
    };

    window.addEventListener('error', onWindowError);
    window.addEventListener('unhandledrejection', onUnhandledRejection);
    console.error = function (...args) {
      recordConsoleError(...args);
      return origWinConsoleError.apply(this, args);
    };
    if (pageWindow.console && pageWindow.console !== console && typeof origPageConsoleError === 'function') {
      pageWindow.console.error = function (...args) {
        recordConsoleError(...args);
        return origPageConsoleError.apply(this, args);
      };
    }

    // 封装注入沙箱的受控 GM_addStyle：自动打上 data-ag-task 属性确保下一轮重跑自动清除旧样式
    const sandboxAddStyle = (cssText) => {
      const styleEl = document.createElement('style');
      styleEl.setAttribute('data-ag-task', sessionId);
      styleEl.textContent = String(cssText ?? '');
      (document.head || document.documentElement).appendChild(styleEl);
      return styleEl;
    };

    const registerCleanup = (fn) => {
      if (typeof fn === 'function') sandboxCleanupFn = fn;
    };

    const paramNames = [
      'GM_addStyle',
      'GM_setValue',
      'GM_getValue',
      'GM_deleteValue',
      'GM_xmlhttpRequest',
      'GM_setClipboard',
      'GM_openInTab',
      'GM_registerMenuCommand',
      'unsafeWindow',
      'AG_SESSION_ID',
      '__agRegisterCleanup',
    ];
    const paramValues = [
      sandboxAddStyle,
      typeof GM_setValue === 'function' ? GM_setValue : gmSet,
      typeof GM_getValue === 'function' ? GM_getValue : gmGet,
      typeof GM_deleteValue === 'function' ? GM_deleteValue : gmDel,
      GM_xmlhttpRequest,
      typeof GM_setClipboard === 'function' ? GM_setClipboard : () => {},
      typeof GM_openInTab === 'function'
        ? GM_openInTab
        : (url) => window.open(url, '_blank', 'noopener,noreferrer'),
      typeof GM_registerMenuCommand === 'function' ? GM_registerMenuCommand : () => {},
      pageWindow,
      sessionId,
      registerCleanup,
    ];

    let passed = false;
    let evidence = '';
    let probeOutput = null;

    try {
      if (mode === 'probe') {
        notifyStatus(`正在执行定向探针 (第 ${round} 轮)...`);
        const probeFn = compileSandboxFn(paramNames, scriptCode, true);
        const rawOut = await probeFn(...paramValues);
        probeOutput = formatProbeValue(rawOut);
        passed = true;
        evidence = '定向探针执行完成';
      } else if (mode === 'exec') {
        notifyStatus(`正在当前页执行直接操作 (第 ${round} 轮)...`);
        let execRet;
        try {
          const execFn = compileSandboxFn(paramNames, scriptCode, false);
          execRet = await execFn(...paramValues);
        } catch (err) {
          runtimeExceptions.push(clipText(err?.stack || err?.message || String(err), 500));
        }

        if (verifyCode && verifyCode.trim()) {
          const verifyFn = compileSandboxFn(paramNames, verifyCode, true);
          const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 3000);
          let lastEvidence = 'verifyCode 未返回断言结果';
          do {
            try {
              const verdict = await verifyFn(...paramValues);
              if (verdict && typeof verdict === 'object' && 'passed' in verdict) {
                passed = Boolean(verdict.passed);
                lastEvidence = String(verdict.evidence ?? (passed ? '页面操作完成' : '页面操作未满足预期'));
              } else if (typeof verdict === 'boolean') {
                passed = verdict;
                lastEvidence = passed ? '页面操作验证返回 true' : '页面操作验证返回 false';
              }
              if (passed) break;
            } catch (verifyErr) {
              passed = false;
              lastEvidence = `verifyCode 执行异常: ${verifyErr?.message || String(verifyErr)}`;
            }
            if (Date.now() + 120 > deadline) break;
            await sleep(120);
          } while (Date.now() < deadline);
          evidence = lastEvidence;
        } else {
          if (execRet !== undefined) {
            probeOutput = formatProbeValue(execRet);
          }
          passed = runtimeExceptions.length === 0 && consoleErrors.length === 0;
          evidence = probeOutput
            ? clipText(probeOutput, 240)
            : (passed ? '页面直接操作执行完成' : '页面直接操作出现异常');
        }
      } else {
        notifyStatus(`正在执行候选油猴脚本 (第 ${round} 轮)...`);
        try {
          const runFn = compileSandboxFn(paramNames, scriptCode, false);
          await runFn(...paramValues);
        } catch (err) {
          runtimeExceptions.push(clipText(err?.stack || err?.message || String(err), 500));
        }

        // 若为 document-start 脚本，等待 DOM 就绪后再开始轮询 verifyCode 断言
        if (document.readyState === 'loading') {
          await waitForRunAtStage('document-end');
        }

        const verifyFn = compileSandboxFn(paramNames, verifyCode, true);
        const deadline = Date.now() + Math.max(100, Number(timeoutMs) || 3000);
        let lastEvidence = 'verifyCode 未返回断言结果';

        do {
          try {
            const verdict = await verifyFn(...paramValues);
            if (verdict && typeof verdict === 'object' && 'passed' in verdict) {
              passed = Boolean(verdict.passed);
              lastEvidence = String(verdict.evidence ?? (passed ? '断言通过' : '断言未满足'));
            } else if (typeof verdict === 'boolean') {
              passed = verdict;
              lastEvidence = passed ? '断言返回 true' : '断言返回 false';
            }
            if (passed) break;
          } catch (verifyErr) {
            passed = false;
            lastEvidence = `verifyCode 执行异常: ${verifyErr?.message || String(verifyErr)}`;
          }
          if (Date.now() + 120 > deadline) break;
          await sleep(120);
        } while (Date.now() < deadline);

        evidence = lastEvidence;
      }
    } catch (fatalErr) {
      passed = false;
      const msg = fatalErr?.stack || fatalErr?.message || String(fatalErr);
      runtimeExceptions.push(clipText(msg, 500));
      evidence = `沙箱编译或执行异常: ${fatalErr?.message || String(fatalErr)}`;
    } finally {
      window.removeEventListener('error', onWindowError);
      window.removeEventListener('unhandledrejection', onUnhandledRejection);
      console.error = origWinConsoleError;
      if (pageWindow.console && pageWindow.console !== console && typeof origPageConsoleError === 'function') {
        pageWindow.console.error = origPageConsoleError;
      }
    }

    let matchedTargetCount = document.querySelectorAll('[data-ag-task]').length;
    if (matchedTargetCount === 0 && lastKnownTargetSelector) {
      try {
        matchedTargetCount = document.querySelectorAll(lastKnownTargetSelector).length;
      } catch {
        matchedTargetCount = 0;
      }
    }

    const resultPayload = {
      candidateId,
      sessionId,
      round,
      mode,
      passed,
      evidence: clipText(evidence, 1000),
      probeOutput,
      matchedTargetCount,
      runtimeExceptions,
      consoleErrors,
      urlAfter: location.href,
    };

    try {
      await bridgeRequest('POST', '/api/result', resultPayload, 10000);
      notifyStatus(
        mode === 'probe'
          ? `第 ${round} 轮探针已回传 (${(probeOutput || '').length} chars)`
          : (mode === 'exec'
              ? `第 ${round} 轮页面操作${passed ? '完成 ✓' : '失败 ✗'}: ${clipText(evidence, 60)}`
              : `第 ${round} 轮验证${passed ? '通过 ✓' : '未通过 ✗'}: ${clipText(evidence, 60)}`),
        !passed
      );
    } catch (postErr) {
      notifyStatus(`回传结果失败: ${postErr.message}`, true);
    }
  }

  // ==================== 启动即检查 document-start 重载缓存 ====================

  const rawPendingReload = gmGet(STORAGE_KEYS.PENDING_RELOAD_CANDIDATE, '');
  if (rawPendingReload) {
    // 第一时间删除缓存键，杜绝脚本崩溃导致页面无限刷新死循环
    gmDel(STORAGE_KEYS.PENDING_RELOAD_CANDIDATE);
    try {
      const pendingCandidate = JSON.parse(rawPendingReload);
      if (pendingCandidate && pendingCandidate.candidateId) {
        gmSet(STORAGE_KEYS.LAST_CANDIDATE_ID, pendingCandidate.candidateId);
        executeCandidate(pendingCandidate, { fromReloadCache: true });
      }
    } catch {
      // 忽略损坏缓存
    }
  }

  // ==================== 后台候选包长轮询引擎 ====================

  let pollingActive = false;
  let lastExecutedCandidateId = gmGet(STORAGE_KEYS.LAST_CANDIDATE_ID, '');

  // 后台标签页的 setTimeout 会被 Chrome 节流（1s 对齐，隐藏 5 分钟后最长 1 分钟/次），
  // 因此退避等待可被 visibilitychange 提前唤醒；正常长轮询到期则不走定时器直接续发。
  let wakePollBackoff = null;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && wakePollBackoff) wakePollBackoff();
  });
  function pollBackoff(ms) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        if (wakePollBackoff === done) wakePollBackoff = null;
        resolve();
      };
      const timer = setTimeout(done, ms);
      wakePollBackoff = done;
    });
  }

  async function startCandidatePollLoop() {
    if (pollingActive) return;
    pollingActive = true;
    while (pollingActive) {
      if (!getBridgeToken()) {
        await pollBackoff(2500);
        continue;
      }
      const pollStartedAt = Date.now();
      try {
        const pollParams = new URLSearchParams({
          after: lastExecutedCandidateId,
          url: location.href,
          sessionId: activeSessionId,
          visible: document.visibilityState === 'visible' ? '1' : '0',
          waitMs: '25000',
        });
        const resp = await bridgeRequest(
          'GET',
          `/api/candidate?${pollParams.toString()}`,
          undefined,
          30000
        );
        if (resp.status === 200 && resp.json && resp.json.candidateId) {
          const cand = resp.json;
          if (cand.candidateId !== lastExecutedCandidateId) {
            lastExecutedCandidateId = cand.candidateId;
            gmSet(STORAGE_KEYS.LAST_CANDIDATE_ID, cand.candidateId);
            await executeCandidate(cand, { fromReloadCache: false });
          }
        } else if (resp.status === 403) {
          notifyStatus('Bridge Token 鉴权失败 (403)，请检查 Token 配置', true);
          await pollBackoff(4000);
        } else if (Date.now() - pollStartedAt < 500) {
          // ponytail: 仅在异常秒返（非长轮询满期）时短暂退避防空转；满期 204 直接续发，不经过会被后台节流的定时器
          await pollBackoff(200);
        }
      } catch {
        // 本地 Bridge 未启动时静默低频退避，绝不向页面 Console 刷屏报错
        await pollBackoff(3000);
      }
    }
  }

  // ponytail: 默认仅在顶层窗口启动后台候选轮询，避免页面内多个广告/第三方 iframe 并发抢跑同一 candidate；若用户在某 iframe 内主动提交了规格，也会按需唤醒该 frame 轮询
  if (!isIframe) {
    startCandidatePollLoop();
  }

  // ==================== L3 会话状态流同步 ====================

  let currentSessionStatus = 'idle';
  let lastSeenStateSeq = 0;
  let statePollActive = false;
  let stateSyncHook = null;
  let renderSessionStateUI = () => {};

  async function fetchSessionStateOnce(waitMs = 0) {
    if (!getBridgeToken() || !activeSessionId) return null;
    const params = new URLSearchParams({
      sessionId: activeSessionId,
      waitMs: String(waitMs),
    });
    if (waitMs > 0) {
      params.set('afterSeq', String(lastSeenStateSeq));
    }
    const resp = await bridgeRequest(
      'GET',
      `/api/session/state?${params.toString()}`,
      undefined,
      waitMs > 0 ? waitMs + 4000 : 8000
    );
    if (resp.status === 200 && resp.json?.ok) {
      const st = resp.json.state;
      if (st && (!st.sessionId || st.sessionId === activeSessionId)) {
        lastSeenStateSeq = Math.max(lastSeenStateSeq, Number(st.seq || 0));
        currentSessionStatus = st.status || 'idle';
      }
      if (typeof stateSyncHook === 'function') {
        stateSyncHook(resp.json);
      }
      return resp.json;
    }
    return null;
  }

  async function startSessionStateSyncLoop() {
    if (statePollActive) return;
    statePollActive = true;
    try {
      while (statePollActive && (panelVisible || currentSessionStatus === 'running')) {
        if (!getBridgeToken()) {
          await sleep(2000);
          continue;
        }
        try {
          await fetchSessionStateOnce(12000);
        } catch {
          await sleep(2500);
        }
      }
    } finally {
      statePollActive = false;
    }
  }

  // ==================== 多轮规格上报公共函数（含 L2 Console/扩展预留接缝） ====================

  /** 按引号与括号深度安全拆分逗号分隔的 CSS 选择器列表 */
  function splitCssSelectors(raw) {
    const str = String(raw || '').trim();
    if (!str) return [];
    const parts = [];
    let buf = '';
    let quote = '';
    let parenDepth = 0;
    let bracketDepth = 0;
    for (let i = 0; i < str.length; i += 1) {
      const ch = str[i];
      if (quote) {
        buf += ch;
        if (ch === '\\' && i + 1 < str.length) {
          buf += str[++i];
        } else if (ch === quote) {
          quote = '';
        }
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        buf += ch;
      } else if (ch === '(') {
        parenDepth += 1;
        buf += ch;
      } else if (ch === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        buf += ch;
      } else if (ch === '[') {
        bracketDepth += 1;
        buf += ch;
      } else if (ch === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
        buf += ch;
      } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
        const trimmed = buf.trim();
        if (trimmed) parts.push(trimmed);
        buf = '';
      } else {
        buf += ch;
      }
    }
    const tail = buf.trim();
    if (tail) parts.push(tail);
    return parts;
  }

  async function submitSpecTurn({
    sessionId = activeSessionId,
    source = 'harness-picker',
    el = null,
    targetSelector = '',
    targets = undefined,
    outerHTMLSnippet = '',
    composedPath = [],
    computedStyles = '',
    includeComputedStyles = false,
    devtoolsAiSummary = '',
    userGoal = '',
    runAt = 'document-idle',
    taskMode = getSelectedTaskMode(),
    model = getSelectedModel(),
    reset = false,
    autoRun = gmGet(STORAGE_KEYS.AUTO_RUN, '1') !== '0',
  }) {
    const resolvedTargets = Array.isArray(targets) && targets.length > 0 ? targets : undefined;
    const resolvedSelector = targetSelector || (resolvedTargets ? resolvedTargets.map((t) => t.selector).filter(Boolean).join(', ') : (el ? computeSelector(el) : ''));
    const resolvedSnippet = outerHTMLSnippet || resolvedTargets?.[0]?.outerHTMLSnippet || (el ? extractCleanSnippet(el) : '');
    const resolvedPath = composedPath.length > 0
      ? composedPath
      : (resolvedTargets?.[0]?.composedPath?.length ? resolvedTargets[0].composedPath : (el ? extractComposedPathSummary(buildComposedPathFromElement(el)) : []));
    const resolvedStyles = computedStyles || (includeComputedStyles && el ? extractComputedStyleSummary(el) : '');
    const mergedAiSummary = mergeAiSummaryWithStyles(devtoolsAiSummary, resolvedStyles);

    if (resolvedSelector) {
      lastKnownTargetSelector = resolvedSelector;
    }

    const payload = {
      sessionId,
      reset,
      autoRun: Boolean(autoRun),
      url: location.href,
      matchPattern: `${location.origin}/*`,
      runAt,
      taskMode,
      model,
      source,
      targetSelector: resolvedSelector,
      targets: resolvedTargets,
      outerHTMLSnippet: resolvedSnippet,
      composedPath: resolvedPath,
      frameUrl: isIframe ? location.href : undefined,
      allFrames: isIframe,
      devtoolsAiSummary: mergedAiSummary,
      userGoal,
    };

    const resp = await bridgeRequest('POST', '/api/spec', payload, 10000);
    if (resp.status !== 200 || !resp.json?.ok) {
      throw new Error(resp.json?.error || `HTTP ${resp.status}`);
    }
    activeSessionId = resp.json.sessionId;
    saveTabSessionId(activeSessionId);
    if (resp.json.state) {
      lastSeenStateSeq = Number(resp.json.state.seq || 0);
      currentSessionStatus = resp.json.agentTriggered ? 'running' : (resp.json.state.status || 'idle');
      if (typeof stateSyncHook === 'function') {
        stateSyncHook(resp.json);
      }
      if (resp.json.agentTriggered || panelVisible) {
        startSessionStateSyncLoop();
      }
    }
    if (isIframe) {
      startCandidatePollLoop();
    }
    return resp.json;
  }

  // 预留给 DevTools Console ($0) 与 L2 本地扩展的标准化推送钩子
  pageWindow.__agBridge = {
    getSessionId: () => activeSessionId,
    newSession: () => {
      activeSessionId = createSessionId();
      saveTabSessionId(activeSessionId);
      return activeSessionId;
    },
    pushSpec: (opts = {}) =>
      submitSpecTurn({
        ...opts,
        source: opts.source || 'devtools-console',
      }),
    togglePanel: () => togglePanelVisibility(),
  };

  // ==================== Shadow DOM 隔离采集浮窗 UI（零 innerHTML，兼容 Trusted Types） ====================

  let panelHost = null;
  let panelVisible = false;
  let panelHiddenByPicker = false;
  let pickerActive = false;
  let pickerBaseTarget = null;
  let pickerCurrentTarget = null;
  let pickerChildTrail = [];
  let pickerDepthOffset = 0;
  let pickerPointerX = 0;
  let pickerPointerY = 0;
  let pickerAnchorX = 0;
  let pickerAnchorY = 0;
  let pickerShiftHeld = false;
  let handledPickerEvents = new WeakSet();
  let pickerWheelAccum = 0;
  let pickerLastWheelStepTs = 0;
  let lastPickedEl = null;
  let lastPickedChildTrail = [];
  let selectedTargets = [];
  let activeTargetIndex = -1;
  let flashHighlightTimer = null;
  let versionChecked = false;
  let pickedMeta = {
    outerHTMLSnippet: '',
    composedPath: [],
    computedStyles: '',
  };
  let uiRefs = null;

  function makeEl(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (v === undefined || v === null) continue;
      if (k === 'textContent') {
        node.textContent = v;
      } else if (k === 'className') {
        node.className = v;
      } else if (k.startsWith('on') && typeof v === 'function') {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else {
        node.setAttribute(k, String(v));
      }
    }
    for (const child of children) {
      if (typeof child === 'string') {
        node.appendChild(document.createTextNode(child));
      } else if (child) {
        node.appendChild(child);
      }
    }
    return node;
  }

  function ensurePanelMounted() {
    if (panelHost && panelHost.isConnected) return;
    const mountTarget = document.documentElement || document.body;
    if (!mountTarget) return;

    panelHost = document.createElement('div');
    panelHost.setAttribute('data-ag-harness', 'root');
    const shadow = panelHost.attachShadow({ mode: 'open' });

    const styleEl = document.createElement('style');
    styleEl.textContent = `
      :host {
        all: initial;
      }
      .ag-panel {
        position: fixed;
        right: 16px;
        bottom: 16px;
        width: 380px;
        max-height: 88vh;
        overflow-y: auto;
        z-index: 2147483646;
        background: #14171f;
        color: #eef2f8;
        border: 1px solid #334155;
        border-radius: 10px;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
        font: 12px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
        padding: 12px;
        box-sizing: border-box;
      }
      .ag-hidden {
        display: none !important;
      }
      .ag-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 8px;
        padding-bottom: 6px;
        border-bottom: 1px solid #263042;
      }
      .ag-title {
        font-weight: 700;
        font-size: 13px;
        color: #60a5fa;
      }
      .ag-header-actions {
        display: flex;
        align-items: center;
        gap: 6px;
      }
      .ag-update-link {
        display: inline-block;
        padding: 2px 8px;
        border-radius: 999px;
        background: #d97706;
        color: #ffffff;
        font-size: 11px;
        font-weight: 700;
        text-decoration: none;
      }
      .ag-update-link:hover {
        background: #b45309;
      }
      .ag-row {
        display: flex;
        gap: 6px;
        align-items: center;
        margin-bottom: 8px;
      }
      .ag-field {
        margin-bottom: 8px;
      }
      .ag-label {
        display: block;
        font-size: 11px;
        color: #94a3b8;
        margin-bottom: 3px;
      }
      input, select, textarea {
        width: 100%;
        box-sizing: border-box;
        background: #0b0e14;
        color: #f1f5f9;
        border: 1px solid #334155;
        border-radius: 6px;
        padding: 6px 8px;
        font: 12px/1.4 ui-monospace, SFMono-Regular, Consolas, monospace;
      }
      input:focus, select:focus, textarea:focus {
        outline: 1px solid #3b82f6;
        border-color: #3b82f6;
      }
      textarea {
        resize: vertical;
        min-height: 52px;
        font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      }
      button {
        cursor: pointer;
        border: 1px solid #334155;
        border-radius: 6px;
        padding: 5px 10px;
        font: 600 12px/1.3 system-ui, -apple-system, sans-serif;
        background: #1e293b;
        color: #e2e8f0;
      }
      button:hover {
        background: #334155;
      }
      .ag-btn-primary {
        background: #2563eb;
        border-color: #1d4ed8;
        color: #ffffff;
        flex: 1;
      }
      .ag-btn-primary:hover {
        background: #1d4ed8;
      }
      .ag-btn-pick-active {
        background: #d97706 !important;
        border-color: #b45309 !important;
        color: #fff !important;
      }
      .ag-status {
        margin-top: 6px;
        padding: 6px 8px;
        border-radius: 6px;
        background: #0f172a;
        color: #93c5fd;
        font-size: 11px;
        word-break: break-all;
      }
      .ag-status-err {
        color: #fca5a5;
        background: #2a1215;
      }
      .ag-highlight {
        position: fixed;
        pointer-events: none;
        z-index: 2147483646;
        border: 2px solid #3b82f6;
        background: rgba(59, 130, 246, 0.16);
        border-radius: 3px;
        box-sizing: border-box;
      }
      .ag-highlight.ag-highlight-shift {
        border-color: #38bdf8;
        box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.3);
      }
      .ag-highlight.ag-highlight-locked {
        border: 3px solid #f59e0b;
        background: rgba(245, 158, 11, 0.22);
        box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.35);
      }
      .ag-highlight-label {
        position: fixed;
        pointer-events: none;
        z-index: 2147483647;
        background: rgba(15, 23, 42, 0.95);
        color: #f8fafc;
        border: 1px solid #3b82f6;
        border-radius: 4px;
        padding: 2px 6px;
        font: 600 11px/1.35 ui-monospace, SFMono-Regular, Consolas, monospace;
        white-space: nowrap;
        max-width: min(560px, 92vw);
        overflow: hidden;
        text-overflow: ellipsis;
        box-shadow: 0 4px 12px rgba(0, 0, 0, 0.35);
      }
      .ag-highlight-label.ag-highlight-locked {
        border-color: #f59e0b;
        background: rgba(69, 26, 3, 0.96);
        color: #fde68a;
      }
      .ag-mini-tools {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 5px;
        flex-wrap: wrap;
      }
      .ag-btn-xs {
        padding: 3px 7px;
        font-size: 11px;
        line-height: 1.25;
      }
      .ag-check-label {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        margin-left: auto;
        font-size: 11px;
        color: #cbd5e1;
        cursor: pointer;
        user-select: none;
      }
      .ag-check-label input[type="checkbox"] {
        width: auto;
        margin: 0;
        padding: 0;
        accent-color: #3b82f6;
      }
      .ag-style-preview {
        margin-top: 5px;
        padding: 5px 7px;
        border-radius: 5px;
        background: #0b0e14;
        border: 1px dashed #334155;
        color: #93c5fd;
        font: 11px/1.35 ui-monospace, SFMono-Regular, Consolas, monospace;
        word-break: break-all;
      }
      .ag-autorun-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        margin-bottom: 6px;
      }
      .ag-autorun-row .ag-check-label {
        margin-left: 0;
      }
      .ag-btn-danger {
        background: #dc2626;
        border-color: #b91c1c;
        color: #ffffff;
      }
      .ag-btn-danger:hover {
        background: #b91c1c;
      }
      .ag-selected-layer {
        position: fixed;
        inset: 0;
        pointer-events: none;
        z-index: 2147483645;
      }
      .ag-selected-box {
        position: fixed;
        pointer-events: none;
        border: 2px solid #22c55e;
        background: rgba(34, 197, 94, 0.14);
        border-radius: 3px;
        box-sizing: border-box;
      }
      .ag-selected-tag {
        position: absolute;
        left: -2px;
        top: -18px;
        background: #16a34a;
        color: #ffffff;
        font: 700 10px/1.3 ui-monospace, SFMono-Regular, Consolas, monospace;
        padding: 1px 5px;
        border-radius: 3px;
        white-space: nowrap;
      }
      .ag-picker-bar {
        position: fixed;
        top: 10px;
        left: 50%;
        transform: translateX(-50%);
        z-index: 2147483647;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 6px 12px;
        border-radius: 999px;
        background: rgba(15, 23, 42, 0.94);
        border: 1px solid #3b82f6;
        color: #f8fafc;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
        font: 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
        max-width: 94vw;
      }
      .ag-picker-bar-text {
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        color: #e2e8f0;
      }
      .ag-picker-bar-done {
        background: #16a34a;
        border-color: #15803d;
        color: #ffffff;
        padding: 3px 10px;
        font-size: 11px;
        flex: none;
      }
      .ag-picker-bar-done:hover {
        background: #15803d;
      }
      .ag-picker-bar-clear {
        padding: 3px 8px;
        font-size: 11px;
        flex: none;
      }
      .ag-selected-list {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        margin-top: 5px;
        max-height: 82px;
        overflow-y: auto;
      }
      .ag-selected-chip {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        max-width: 100%;
        background: #0f172a;
        border: 1px solid #334155;
        border-radius: 999px;
        padding: 2px 7px;
        font: 11px/1.3 ui-monospace, SFMono-Regular, Consolas, monospace;
        color: #cbd5e1;
      }
      .ag-selected-chip.ag-selected-chip-active {
        border-color: #22c55e;
        background: #052e16;
        color: #bbf7d0;
      }
      .ag-chip-label {
        cursor: pointer;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        max-width: 240px;
      }
      .ag-chip-del {
        border: none;
        background: transparent;
        color: #94a3b8;
        padding: 0 2px;
        font-size: 12px;
        line-height: 1;
        cursor: pointer;
      }
      .ag-chip-del:hover {
        background: transparent;
        color: #f87171;
      }
      .ag-install-bar {
        display: flex;
        align-items: center;
        gap: 6px;
        margin-top: 6px;
      }
      .ag-btn-install, .ag-btn-install-build {
        flex: 1;
        display: inline-block;
        text-align: center;
        padding: 6px 10px;
        border-radius: 6px;
        background: #16a34a;
        border: 1px solid #15803d;
        color: #ffffff;
        font: 700 12px/1.3 system-ui, -apple-system, sans-serif;
        text-decoration: none;
        cursor: pointer;
      }
      .ag-btn-install:hover, .ag-btn-install-build:hover {
        background: #15803d;
      }
    `;

    const selectedOverlayLayer = makeEl('div', { className: 'ag-selected-layer' });
    const highlightBox = makeEl('div', { className: 'ag-highlight ag-hidden' });
    const highlightLabel = makeEl('div', { className: 'ag-highlight-label ag-hidden' });
    const pickerBarText = makeEl('span', { className: 'ag-picker-bar-text' });
    const pickerBarClearBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-picker-bar-clear ag-hidden',
        onClick: () => clearSelectedTargets(),
      },
      ['清空']
    );
    const pickerBarDoneBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-picker-bar-done',
        onClick: () => setPickerMode(false),
      },
      ['完成 (0)']
    );
    const pickerBar = makeEl(
      'div',
      { className: 'ag-picker-bar ag-hidden', role: 'toolbar', 'aria-label': '元素拾取控制条' },
      [pickerBarText, pickerBarClearBtn, pickerBarDoneBtn]
    );
    const sessionInput = makeEl('input', {
      type: 'text',
      'aria-label': '会话 ID',
    });
    sessionInput.value = activeSessionId;

    const newSessBtn = makeEl(
      'button',
      {
        type: 'button',
        title: '开启全新需求会话（清空前序 turns 增量流）',
        onClick: () => {
          activeSessionId = createSessionId();
          saveTabSessionId(activeSessionId);
          sessionInput.value = activeSessionId;
          lastSeenStateSeq = 0;
          currentSessionStatus = 'idle';
          renderSessionStateUI({ state: null, spec: null });
          notifyStatus(`已切换新会话: ${activeSessionId}`);
        },
      },
      ['新会话']
    );

    const pickBtn = makeEl(
      'button',
      {
        type: 'button',
        onClick: () => setPickerMode(!pickerActive),
      },
      ['拾取元素']
    );

    const selectorInput = makeEl('input', {
      type: 'text',
      placeholder: '点击「拾取元素」多选，或输入 CSS 选择器（逗号分隔）',
      'aria-label': '目标 CSS 选择器',
    });
    selectorInput.addEventListener('input', () => {
      selectedTargets = [];
      activeTargetIndex = -1;
      lastPickedEl = null;
      lastPickedChildTrail = [];
      pickedMeta = { outerHTMLSnippet: '', composedPath: [], computedStyles: '' };
      renderSelectedTargetChips();
      refreshComputedStylePreview();
    });

    const clearTargetsBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-btn-xs ag-hidden',
        title: '清空当前已选目标元素',
        onClick: () => clearSelectedTargets(),
      },
      ['清空']
    );

    const selectedListEl = makeEl('div', { className: 'ag-selected-list ag-hidden' });

    const parentStepBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-btn-xs',
        title: '将已选目标向父级容器扩大一层（拾取时也可按住 Shift 向上滚轮或按 ↑）',
        onClick: () => adjustLockedElement('up'),
      },
      ['↑ 父级']
    );

    const childStepBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-btn-xs',
        title: '将已选目标向子级节点缩小一层（拾取时也可按住 Shift 向下滚轮或按 ↓）',
        onClick: () => adjustLockedElement('down'),
      },
      ['↓ 子级']
    );

    const includeStylesCheckbox = makeEl('input', {
      type: 'checkbox',
      'aria-label': '附带局部计算样式',
    });

    const stylePreviewBox = makeEl('div', {
      className: 'ag-style-preview ag-hidden',
    });

    includeStylesCheckbox.addEventListener('change', () => {
      refreshComputedStylePreview();
    });

    const includeStylesLabel = makeEl('label', {
      className: 'ag-check-label',
      title: '勾选后提交时自动附带目标元素的精选计算样式（约 50~90 tokens，不勾选不发送）',
    }, [includeStylesCheckbox, '附带局部计算样式']);

    const taskModeSelect = makeEl('select', { 'aria-label': '任务模式' });
    for (const tm of TASK_MODES) {
      taskModeSelect.appendChild(makeEl('option', { value: tm.id, textContent: tm.label }));
    }
    taskModeSelect.value = getSelectedTaskMode();

    const runAtSelect = makeEl('select', { 'aria-label': '油猴 @run-at 时机' }, [
      makeEl('option', { value: 'document-idle', textContent: 'document-idle (默认/SPA)' }),
      makeEl('option', { value: 'document-end', textContent: 'document-end (DOM就绪)' }),
      makeEl('option', { value: 'document-start', textContent: 'document-start (抢先拦截)' }),
    ]);
    const runAtField = makeEl('div', { className: 'ag-field' }, [
      makeEl('label', { className: 'ag-label', textContent: '运行时机 (@run-at，仅油猴生效)' }),
      runAtSelect,
    ]);

    const modelSelect = makeEl('select', { 'aria-label': '选择模型' });
    (() => {
      const groups = new Map();
      for (const m of ORCHESTRATOR_MODELS) {
        if (!groups.has(m.group)) {
          const og = makeEl('optgroup', { label: m.group });
          groups.set(m.group, og);
          modelSelect.appendChild(og);
        }
        groups.get(m.group).appendChild(makeEl('option', { value: m.id, textContent: m.label }));
      }
      modelSelect.value = getSelectedModel();
    })();
    modelSelect.addEventListener('change', () => {
      gmSet(STORAGE_KEYS.MODEL, modelSelect.value);
    });

    const aiSummaryInput = makeEl('textarea', {
      placeholder: '粘贴 Chrome DevTools AI 分析要点（如动态渲染机制、事件绑定说明，可选）',
      'aria-label': 'DevTools AI 分析摘要',
    });

    const goalInput = makeEl('textarea', {
      placeholder: '输入指令（直接操作浏览器 / 写 Playwright 等脚本 / 写油猴脚本）或同会话追问 (Ctrl+Enter 提交)',
      'aria-label': '本轮需求或追问',
    });

    const syncTaskModeUi = () => {
      const m = taskModeSelect.value;
      const showRunAt = m === 'auto' || m === 'userscript';
      runAtField.classList.toggle('ag-hidden', !showRunAt);
      if (m === 'direct') {
        goalInput.placeholder = '直接描述要在浏览器中执行的操作（非沙箱直接操作/点击/填表/提取，Ctrl+Enter 提交）';
      } else if (m === 'userscript') {
        goalInput.placeholder = '输入油猴脚本需求或增量追问（自动沙箱验证并打包 .user.js，Ctrl+Enter 提交）';
      } else if (m === 'script') {
        goalInput.placeholder = '描述要编写的 Playwright / Puppeteer / CDP / 网页脚本需求 (Ctrl+Enter 提交)';
      } else {
        goalInput.placeholder = '输入指令（直接操作浏览器 / 写 Playwright 等脚本 / 写油猴脚本）或同会话追问 (Ctrl+Enter 提交)';
      }
    };
    syncTaskModeUi();
    taskModeSelect.addEventListener('change', () => {
      gmSet(STORAGE_KEYS.TASK_MODE, taskModeSelect.value);
      syncTaskModeUi();
    });

    const tokenInput = makeEl('input', {
      type: 'password',
      placeholder: '粘贴 X-Bridge-Token',
      'aria-label': 'X-Bridge-Token',
    });
    tokenInput.value = getBridgeToken();
    tokenInput.addEventListener('change', () => {
      gmSet(STORAGE_KEYS.TOKEN, tokenInput.value.trim());
      startCandidatePollLoop();
      if (panelVisible) {
        fetchSessionStateOnce(0).catch(() => {});
        startSessionStateSyncLoop();
      }
    });

    const autoRunCheckbox = makeEl('input', {
      type: 'checkbox',
      'aria-label': '自动唤醒 Antigravity 执行',
    });
    autoRunCheckbox.checked = gmGet(STORAGE_KEYS.AUTO_RUN, '1') !== '0';

    const autoRunLabel = makeEl('label', {
      className: 'ag-check-label',
      title: '开启后提交即唤醒本地 Antigravity CLI，并直接打开新浏览器窗口查看对话',
    }, [autoRunCheckbox, '自动唤醒 Antigravity CLI (开新窗口)']);

    const statusBox = makeEl('div', {
      className: 'ag-status',
      role: 'status',
      textContent: getBridgeToken() ? '就绪：支持多选拾取与唤醒 CLI 新窗口对话' : '请先填入 X-Bridge-Token',
    });

    const installBar = makeEl('div', { className: 'ag-install-bar ag-hidden' });

    const triggerBuildDistFromPanel = async (btnEl) => {
      const origText = btnEl ? btnEl.textContent : '';
      if (btnEl) {
        btnEl.disabled = true;
        btnEl.textContent = '正在打包…';
      }
      try {
        const resp = await bridgeRequest('POST', '/api/build-dist', {}, 10000);
        if (resp.status !== 200 || !resp.json?.ok) {
          throw new Error(resp.json?.error || `HTTP ${resp.status}`);
        }
        notifyStatus(`打包完成: ${resp.json.fileName}`);
        await fetchSessionStateOnce(0).catch(() => {});
        if (resp.json.installUrl) {
          window.open(resp.json.installUrl, '_blank', 'noopener,noreferrer');
        }
      } catch (err) {
        notifyStatus(`打包失败: ${err.message}`, true);
      } finally {
        if (btnEl && btnEl.isConnected) {
          btnEl.disabled = false;
          btnEl.textContent = origText;
        }
      }
    };

    const handleCancelRun = async () => {
      cancelBtn.disabled = true;
      try {
        const resp = await bridgeRequest('POST', '/api/agent/cancel', {}, 8000);
        if (resp.status === 200 && resp.json?.ok) {
          if (resp.json.state) {
            lastSeenStateSeq = Math.max(lastSeenStateSeq, Number(resp.json.state.seq || 0));
            currentSessionStatus = resp.json.state.status || 'cancelled';
            renderSessionStateUI({ state: resp.json.state, spec: null });
          }
          notifyStatus(resp.json.cancelled ? '已由用户中止本轮执行' : '当前无运行中任务');
        } else {
          notifyStatus(`中止失败: ${resp.json?.error || resp.status}`, true);
        }
      } catch (err) {
        notifyStatus(`中止失败: ${err.message}`, true);
      } finally {
        cancelBtn.disabled = false;
      }
    };

    const handleRerunAgent = async () => {
      rerunBtn.disabled = true;
      notifyStatus('正在唤醒 Antigravity CLI...');
      try {
        const resp = await bridgeRequest('POST', '/api/agent/run', {
          sessionId: activeSessionId,
          taskMode: taskModeSelect.value,
          model: modelSelect.value,
        }, 12000);
        if (resp.status !== 200 || !resp.json?.ok) {
          throw new Error(resp.json?.error || `HTTP ${resp.status}`);
        }
        currentSessionStatus = 'running';
        if (resp.json.cliWindowOpened && resp.json.cliWindowUrl) {
          notifyStatus(`已唤醒 Antigravity CLI 并打开新窗口 (${resp.json.cliWindowUrl})`);
        } else if (resp.json.cliWindowReused) {
          notifyStatus('已唤醒 Antigravity CLI，请在已打开的 CLI 对话窗口查看');
        } else {
          notifyStatus('已唤醒 Antigravity CLI 执行中…');
        }
        await fetchSessionStateOnce(0).catch(() => {});
        startSessionStateSyncLoop();
      } catch (err) {
        notifyStatus(`重跑失败: ${err.message}`, true);
      } finally {
        rerunBtn.disabled = false;
      }
    };

    let prevRenderedStatus = 'idle';
    renderSessionStateUI = (payload) => {
      const st = payload?.state || null;
      const spec = payload?.spec || null;
      const events = Array.isArray(st?.events) ? st.events : [];
      const turns = Array.isArray(spec?.turns) ? spec.turns : [];
      const status = st?.status || 'idle';
      const isRunning = status === 'running';

      cancelBtn.classList.toggle('ag-hidden', !isRunning);
      const canRerun = !isRunning && (turns.length > 0 || events.length > 0) && (status === 'failed' || status === 'error' || status === 'cancelled' || (status === 'idle' && !st?.lastSummary));
      rerunBtn.classList.toggle('ag-hidden', !canRerun);
      submitBtn.disabled = isRunning && autoRunCheckbox.checked;

      const activeMode = st?.taskMode || spec?.taskMode || '';
      const canBuildUserscript = st?.lastResult?.passed === true
        && st?.lastResult?.mode === 'run'
        && !isRunning
        && (!activeMode || activeMode === 'userscript' || activeMode === 'auto');
      installBar.textContent = '';
      if (st?.distScript?.installUrl) {
        const installAnchor = makeEl(
          'a',
          {
            href: st.distScript.installUrl,
            target: '_blank',
            rel: 'noopener noreferrer',
            className: 'ag-btn-install',
          },
          [`⬇ 一键永久安装（${clipText(st.distScript.name || st.distScript.fileName || '脚本', 24)}）`]
        );
        const rebuildBtn = makeEl(
          'button',
          {
            type: 'button',
            className: 'ag-btn-xs',
            onClick: () => triggerBuildDistFromPanel(rebuildBtn),
          },
          ['重新打包']
        );
        installBar.appendChild(installAnchor);
        installBar.appendChild(rebuildBtn);
        installBar.classList.remove('ag-hidden');
      } else if (canBuildUserscript) {
        const buildAndInstallBtn = makeEl(
          'button',
          {
            type: 'button',
            className: 'ag-btn-install-build',
            onClick: () => triggerBuildDistFromPanel(buildAndInstallBtn),
          },
          ['打包并一键永久安装']
        );
        installBar.appendChild(buildAndInstallBtn);
        installBar.classList.remove('ag-hidden');
      } else {
        installBar.classList.add('ag-hidden');
      }

      if (prevRenderedStatus === 'running' && !isRunning && st?.phase) {
        notifyStatus(st.phase, status === 'failed' || status === 'error');
      }
      prevRenderedStatus = status;
    };

    stateSyncHook = renderSessionStateUI;

    const handleFormSubmit = async () => {
      const tokenVal = tokenInput.value.trim();
      if (tokenVal) gmSet(STORAGE_KEYS.TOKEN, tokenVal);
      const sessVal = sessionInput.value.trim() || activeSessionId;
      activeSessionId = sessVal;
      saveTabSessionId(activeSessionId);

      const selectorVal = selectorInput.value.trim();
      const goalVal = goalInput.value.trim();
      if (!selectorVal && !goalVal && selectedTargets.length === 0) {
        notifyStatus('请至少拾取/填写目标选择器或输入本轮需求', true);
        return;
      }

      const includeStyles = Boolean(includeStylesCheckbox.checked);
      let payloadTargets;
      let resolvedSelectorVal = selectorVal;
      let snippet = pickedMeta.outerHTMLSnippet;
      let compPath = pickedMeta.composedPath;
      let compStyles = includeStyles ? pickedMeta.computedStyles : '';

      if (selectedTargets.length > 0) {
        payloadTargets = selectedTargets.map((item) => {
          const itemStyles = includeStyles
            ? (item.computedStyles || (item.el?.isConnected ? extractComputedStyleSummary(item.el) : ''))
            : '';
          return {
            selector: item.selector,
            outerHTMLSnippet: item.outerHTMLSnippet,
            composedPath: item.composedPath,
            computedStyles: itemStyles || undefined,
          };
        });
        resolvedSelectorVal = selectedTargets.map((t) => t.selector).filter(Boolean).join(', ');
        snippet = selectedTargets[0].outerHTMLSnippet || snippet;
        compPath = selectedTargets[0].composedPath?.length ? selectedTargets[0].composedPath : compPath;
        if (includeStyles) {
          compStyles = payloadTargets.length === 1
            ? (payloadTargets[0].computedStyles || '')
            : payloadTargets
                .filter((t) => t.computedStyles)
                .map((t, idx) => `#${idx + 1} ${t.selector}: ${t.computedStyles}`)
                .join(' | ');
        }
      } else if (selectorVal) {
        const manualParts = splitCssSelectors(selectorVal);
        if (manualParts.length > 1) {
          payloadTargets = manualParts.slice(0, 20).map((sel) => {
            try {
              const el = document.querySelector(sel);
              if (el) {
                return {
                  selector: sel,
                  outerHTMLSnippet: extractCleanSnippet(el),
                  composedPath: extractComposedPathSummary(buildComposedPathFromElement(el)),
                  computedStyles: includeStyles ? extractComputedStyleSummary(el) : undefined,
                };
              }
            } catch {
              // 忽略非标准选择器查询异常
            }
            return { selector: sel };
          });
          snippet = payloadTargets.find((t) => t.outerHTMLSnippet)?.outerHTMLSnippet || '';
          compPath = payloadTargets.find((t) => t.composedPath?.length)?.composedPath || [];
          if (includeStyles) {
            compStyles = payloadTargets
              .filter((t) => t.computedStyles)
              .map((t, idx) => `#${idx + 1} ${t.selector}: ${t.computedStyles}`)
              .join(' | ');
          }
        } else if (!snippet || (includeStyles && !compStyles)) {
          let matchedEl = lastPickedEl && lastPickedEl.isConnected ? lastPickedEl : null;
          try {
            matchedEl = matchedEl || document.querySelector(selectorVal);
            if (matchedEl) {
              if (!snippet) snippet = extractCleanSnippet(matchedEl);
              if (!compPath.length) compPath = extractComposedPathSummary(buildComposedPathFromElement(matchedEl));
              if (includeStyles && !compStyles) {
                compStyles = extractComputedStyleSummary(matchedEl);
              }
            }
          } catch {
            // 忽略非标准选择器查询异常
          }
        }
      }

      const wantAutoRun = Boolean(autoRunCheckbox.checked);
      notifyStatus(wantAutoRun ? '正在提交规格并唤醒 Antigravity CLI...' : '正在上报本轮规格至本地 Bridge...');
      try {
        const res = await submitSpecTurn({
          sessionId: sessVal,
          source: 'harness-picker',
          targetSelector: resolvedSelectorVal,
          targets: payloadTargets,
          outerHTMLSnippet: snippet,
          composedPath: compPath,
          computedStyles: compStyles,
          devtoolsAiSummary: aiSummaryInput.value.trim(),
          userGoal: goalVal,
          runAt: runAtSelect.value,
          taskMode: taskModeSelect.value,
          model: modelSelect.value,
          autoRun: wantAutoRun,
        });
        sessionInput.value = res.sessionId;
        goalInput.value = '';
        selectedTargets = [];
        activeTargetIndex = -1;
        pickedMeta = { outerHTMLSnippet: '', composedPath: [], computedStyles: '' };
        lastPickedEl = null;
        lastPickedChildTrail = [];
        renderSelectedTargetChips();
        refreshComputedStylePreview();
        if (res.agentTriggered) {
          notifyStatus(
            res.cliWindowOpened && res.cliWindowUrl
              ? `已提交第 ${res.turnCount} 轮，已唤醒 CLI 并打开新窗口 (${res.cliWindowUrl})`
              : (res.cliWindowReused
                  ? `已提交第 ${res.turnCount} 轮，已在已打开的 CLI 窗口中继续执行`
                  : `已提交第 ${res.turnCount} 轮，正在自动唤醒 Antigravity CLI…`)
          );
        } else if (wantAutoRun && res.autoRunEnabled === false) {
          notifyStatus(`已提交第 ${res.turnCount} 轮（本地 Bridge 为手动模式，未开启自动唤醒）`);
        } else {
          notifyStatus(`已提交 ${res.sessionId} 第 ${res.turnCount} 轮规格 (turns=${res.turnCount})`);
        }
      } catch (err) {
        notifyStatus(`提交失败: ${err.message}`, true);
      }
    };

    goalInput.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        handleFormSubmit();
      }
    });

    const submitBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-btn-primary',
        onClick: handleFormSubmit,
      },
      [autoRunCheckbox.checked ? '提交并自动执行' : '仅提交本轮规格']
    );

    const cancelBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-btn-danger ag-hidden',
        onClick: handleCancelRun,
      },
      ['中止本轮']
    );

    const rerunBtn = makeEl(
      'button',
      {
        type: 'button',
        className: 'ag-hidden',
        onClick: handleRerunAgent,
      },
      ['重新执行']
    );

    autoRunCheckbox.addEventListener('change', () => {
      gmSet(STORAGE_KEYS.AUTO_RUN, autoRunCheckbox.checked ? '1' : '0');
      submitBtn.textContent = autoRunCheckbox.checked ? '提交并自动执行' : '仅提交本轮规格';
    });

    const updateLink = makeEl(
      'a',
      {
        href: `${getBridgeUrl()}/install/harness.user.js`,
        target: '_blank',
        rel: 'noopener noreferrer',
        className: 'ag-update-link ag-hidden',
        title: '点击一键升级本地最新版桥接油猴脚本',
      },
      ['更新新版']
    );

    const closeBtn = makeEl(
      'button',
      {
        type: 'button',
        'aria-label': '关闭面板',
        onClick: () => togglePanelVisibility(false),
      },
      ['×']
    );

    const tokenDetails = makeEl('details', { className: 'ag-field' }, [
      makeEl('summary', { className: 'ag-label', textContent: '连接配置 (X-Bridge-Token)' }),
      tokenInput,
    ]);
    if (!getBridgeToken()) {
      tokenDetails.setAttribute('open', 'open');
    }

    const panelContainer = makeEl('div', { className: 'ag-panel ag-hidden', role: 'dialog', 'aria-label': 'Antigravity 通用浏览器桥接面板' }, [
      makeEl('div', { className: 'ag-header' }, [
        makeEl('span', { className: 'ag-title', textContent: `Antigravity 浏览器桥接 v${HARNESS_VERSION}` }),
        makeEl('div', { className: 'ag-header-actions' }, [updateLink, closeBtn]),
      ]),
      makeEl('div', { className: 'ag-field' }, [
        makeEl('label', { className: 'ag-label', textContent: '会话 ID (保持不变即多轮追加 turns[])' }),
        makeEl('div', { className: 'ag-row' }, [sessionInput, newSessBtn]),
      ]),
      makeEl('div', { className: 'ag-field' }, [
        makeEl('label', { className: 'ag-label', textContent: '任务模式 (默认通用路由 · 支持直操/油猴/Playwright)' }),
        taskModeSelect,
      ]),
      makeEl('div', { className: 'ag-field' }, [
        makeEl('label', { className: 'ag-label', textContent: '目标选择器 (支持多选 · 拾取时隐藏面板 · Shift+滚轮/↑↓切层级)' }),
        makeEl('div', { className: 'ag-row' }, [selectorInput, pickBtn]),
        makeEl('div', { className: 'ag-mini-tools' }, [parentStepBtn, childStepBtn, clearTargetsBtn, includeStylesLabel]),
        selectedListEl,
        stylePreviewBox,
      ]),
      runAtField,
      makeEl('div', { className: 'ag-field' }, [
        makeEl('label', { className: 'ag-label', textContent: '模型 (桌面版 Orchestrator)' }),
        modelSelect,
      ]),
      makeEl('div', { className: 'ag-field' }, [
        makeEl('label', { className: 'ag-label', textContent: 'DevTools AI 分析摘要 (可选)' }),
        aiSummaryInput,
      ]),
      makeEl('div', { className: 'ag-field' }, [
        makeEl('label', { className: 'ag-label', textContent: '本轮需求 / 增量追问' }),
        goalInput,
      ]),
      tokenDetails,
      makeEl('div', { className: 'ag-autorun-row' }, [autoRunLabel]),
      makeEl('div', { className: 'ag-row' }, [submitBtn, cancelBtn, rerunBtn]),
      statusBox,
      installBar,
    ]);

    shadow.appendChild(styleEl);
    shadow.appendChild(selectedOverlayLayer);
    shadow.appendChild(highlightBox);
    shadow.appendChild(highlightLabel);
    shadow.appendChild(pickerBar);
    shadow.appendChild(panelContainer);
    mountTarget.appendChild(panelHost);

    uiRefs = {
      panelContainer,
      selectedOverlayLayer,
      highlightBox,
      highlightLabel,
      pickerBar,
      pickerBarText,
      pickerBarClearBtn,
      pickerBarDoneBtn,
      updateLink,
      pickBtn,
      parentStepBtn,
      childStepBtn,
      clearTargetsBtn,
      selectedListEl,
      includeStylesCheckbox,
      stylePreviewBox,
      autoRunCheckbox,
      submitBtn,
      cancelBtn,
      rerunBtn,
      installBar,
      sessionInput,
      taskModeSelect,
      syncTaskModeUi,
      selectorInput,
      runAtSelect,
      modelSelect,
      aiSummaryInput,
      goalInput,
      tokenInput,
      statusBox,
    };

    statusUpdateHook = (msg, isErr = false) => {
      statusBox.textContent = msg;
      statusBox.className = isErr ? 'ag-status ag-status-err' : 'ag-status';
    };
  }

  function hideHighlight() {
    if (!uiRefs) return;
    if (flashHighlightTimer) {
      clearTimeout(flashHighlightTimer);
      flashHighlightTimer = null;
    }
    uiRefs.highlightBox.classList.add('ag-hidden');
    uiRefs.highlightLabel.classList.add('ag-hidden');
  }

  function renderHighlightForElement(target, depthOffset = 0, showHint = true) {
    if (!uiRefs || !target || !target.isConnected) {
      hideHighlight();
      return;
    }
    const rect = getEffectiveElementRect(target);
    const box = uiRefs.highlightBox;
    const label = uiRefs.highlightLabel;
    const isAdjusted = depthOffset !== 0 || (pickerActive && pickerCurrentTarget && pickerBaseTarget && pickerCurrentTarget !== pickerBaseTarget);
    const isShiftPrewarm = Boolean(pickerActive && showHint && pickerShiftHeld && !isAdjusted);
    box.style.left = `${rect.left}px`;
    box.style.top = `${rect.top}px`;
    box.style.width = `${Math.max(2, rect.width)}px`;
    box.style.height = `${Math.max(2, rect.height)}px`;
    box.classList.toggle('ag-highlight-locked', Boolean(isAdjusted));
    box.classList.toggle('ag-highlight-shift', isShiftPrewarm);
    box.classList.remove('ag-hidden');

    label.textContent = formatElementBadge(target, depthOffset, showHint, pickerShiftHeld);
    label.classList.toggle('ag-highlight-locked', Boolean(isAdjusted));
    const vh = window.innerHeight || 720;
    const vw = window.innerWidth || 1024;
    const rawTop = rect.top >= 28 ? rect.top - 24 : rect.top + 4;
    const labelTop = Math.min(Math.max(4, rawTop), Math.max(4, vh - 28));
    const labelLeft = Math.min(Math.max(4, rect.left), Math.max(4, vw - 320));
    label.style.top = `${labelTop}px`;
    label.style.left = `${labelLeft}px`;
    label.classList.remove('ag-hidden');
  }

  function flashHighlightElement(target, durationMs = 1200) {
    renderHighlightForElement(target, 0, false);
    if (flashHighlightTimer) clearTimeout(flashHighlightTimer);
    flashHighlightTimer = setTimeout(() => {
      flashHighlightTimer = null;
      if (!pickerActive) hideHighlight();
    }, durationMs);
  }

  function resolveCurrentTargetElement() {
    if (lastPickedEl && lastPickedEl.isConnected) return lastPickedEl;
    if (!uiRefs) return null;
    const sel = uiRefs.selectorInput.value.trim();
    if (!sel) return null;
    try {
      const found = document.querySelector(sel);
      if (found && isNavigableElement(found)) return found;
    } catch {
      // 忽略非标准选择器查询异常
    }
    return null;
  }

  function refreshComputedStylePreview() {
    if (!uiRefs) return;
    if (!uiRefs.includeStylesCheckbox.checked) {
      uiRefs.stylePreviewBox.textContent = '';
      uiRefs.stylePreviewBox.classList.add('ag-hidden');
      return;
    }
    let styleText = pickedMeta.computedStyles;
    if (!styleText) {
      const el = resolveCurrentTargetElement();
      if (el) {
        styleText = extractComputedStyleSummary(el);
        pickedMeta.computedStyles = styleText;
      }
    }
    uiRefs.stylePreviewBox.textContent = styleText
      ? `[ComputedStyle] ${styleText}`
      : '已开启：拾取或填写有效选择器后将在提交时自动附带计算样式';
    uiRefs.stylePreviewBox.classList.remove('ag-hidden');
  }

  function buildTargetRecord(target, childTrail = []) {
    return {
      el: target,
      selector: computeSelector(target),
      outerHTMLSnippet: extractCleanSnippet(target),
      composedPath: extractComposedPathSummary(buildComposedPathFromElement(target)),
      computedStyles: extractComputedStyleSummary(target),
      childTrail: [...childTrail],
    };
  }

  function updatePickerBar() {
    if (!uiRefs) return;
    const count = selectedTargets.length;
    uiRefs.pickerBarText.textContent = `拾取中 (已选 ${count} 个) · 点击添加/取消 · Shift+滚轮/↑↓切层级 · Enter完成 · Esc返回`;
    uiRefs.pickerBarDoneBtn.textContent = `完成 (${count})`;
    uiRefs.pickerBarClearBtn.classList.toggle('ag-hidden', count === 0);
  }

  function renderSelectedOverlays() {
    if (!uiRefs) return;
    const layer = uiRefs.selectedOverlayLayer;
    layer.textContent = '';
    if (!pickerActive || selectedTargets.length === 0) return;
    selectedTargets.forEach((item, idx) => {
      if (!item?.el || !item.el.isConnected) return;
      const rect = getEffectiveElementRect(item.el);
      const box = makeEl('div', { className: 'ag-selected-box' }, [
        makeEl('span', { className: 'ag-selected-tag', textContent: `#${idx + 1}` }),
      ]);
      box.style.left = `${rect.left}px`;
      box.style.top = `${rect.top}px`;
      box.style.width = `${Math.max(2, rect.width)}px`;
      box.style.height = `${Math.max(2, rect.height)}px`;
      layer.appendChild(box);
    });
  }

  function renderSelectedTargetChips() {
    if (!uiRefs) return;
    const listEl = uiRefs.selectedListEl;
    listEl.textContent = '';
    const count = selectedTargets.length;
    uiRefs.clearTargetsBtn.classList.toggle('ag-hidden', count === 0);
    if (count === 0) {
      listEl.classList.add('ag-hidden');
      return;
    }
    selectedTargets.forEach((item, idx) => {
      const chip = makeEl(
        'span',
        {
          className: idx === activeTargetIndex ? 'ag-selected-chip ag-selected-chip-active' : 'ag-selected-chip',
        },
        [
          makeEl('span', {
            className: 'ag-chip-label',
            title: `${item.selector}（点击设为微调焦点并高亮定位）`,
            textContent: `#${idx + 1} ${item.selector}`,
            onClick: () => {
              activeTargetIndex = idx;
              lastPickedEl = item.el;
              lastPickedChildTrail = [...(item.childTrail || [])];
              pickedMeta = {
                outerHTMLSnippet: item.outerHTMLSnippet,
                composedPath: item.composedPath,
                computedStyles: item.computedStyles,
              };
              renderSelectedTargetChips();
              refreshComputedStylePreview();
              if (item.el && item.el.isConnected) {
                flashHighlightElement(item.el, 1200);
              }
            },
          }),
          makeEl('button', {
            type: 'button',
            className: 'ag-chip-del',
            title: '移除此目标元素',
            'aria-label': `移除 #${idx + 1}`,
            onClick: () => removeSelectedTarget(idx),
          }, ['×']),
        ]
      );
      listEl.appendChild(chip);
    });
    listEl.classList.remove('ag-hidden');
  }

  function syncSelectorInputFromTargets() {
    if (!uiRefs) return;
    if (selectedTargets.length === 0) {
      activeTargetIndex = -1;
      lastPickedEl = null;
      lastPickedChildTrail = [];
      pickedMeta = { outerHTMLSnippet: '', composedPath: [], computedStyles: '' };
      uiRefs.selectorInput.value = '';
      renderSelectedTargetChips();
      refreshComputedStylePreview();
      return;
    }
    if (activeTargetIndex < 0 || activeTargetIndex >= selectedTargets.length) {
      activeTargetIndex = selectedTargets.length - 1;
    }
    const activeItem = selectedTargets[activeTargetIndex];
    const combinedSelector = selectedTargets.map((t) => t.selector).filter(Boolean).join(', ');
    uiRefs.selectorInput.value = combinedSelector;
    lastKnownTargetSelector = combinedSelector;
    lastPickedEl = activeItem.el;
    lastPickedChildTrail = [...(activeItem.childTrail || [])];
    pickedMeta = {
      outerHTMLSnippet: activeItem.outerHTMLSnippet,
      composedPath: activeItem.composedPath,
      computedStyles: activeItem.computedStyles,
    };
    renderSelectedTargetChips();
    refreshComputedStylePreview();
  }

  function removeSelectedTarget(index) {
    if (index < 0 || index >= selectedTargets.length) return;
    selectedTargets.splice(index, 1);
    if (activeTargetIndex >= selectedTargets.length) {
      activeTargetIndex = selectedTargets.length - 1;
    }
    syncSelectorInputFromTargets();
    renderSelectedOverlays();
    updatePickerBar();
    notifyStatus(
      selectedTargets.length > 0
        ? `已保留 ${selectedTargets.length} 个目标元素`
        : '已清空已选目标元素'
    );
  }

  function clearSelectedTargets() {
    selectedTargets = [];
    activeTargetIndex = -1;
    syncSelectorInputFromTargets();
    renderSelectedOverlays();
    updatePickerBar();
    notifyStatus('已清空已选目标元素');
  }

  function togglePickedElement(target, childTrail = []) {
    if (!uiRefs || !target || !target.isConnected) return;
    const existingIdx = selectedTargets.findIndex((item) => item.el === target);
    if (existingIdx >= 0) {
      selectedTargets.splice(existingIdx, 1);
      if (activeTargetIndex >= selectedTargets.length) {
        activeTargetIndex = selectedTargets.length - 1;
      }
      syncSelectorInputFromTargets();
      renderSelectedOverlays();
      updatePickerBar();
      notifyStatus(`已取消选中，当前共 ${selectedTargets.length} 个目标元素`);
      return;
    }
    if (selectedTargets.length >= 20) {
      notifyStatus('最多支持同时选择 20 个目标元素', true);
      return;
    }
    selectedTargets.push(buildTargetRecord(target, childTrail));
    activeTargetIndex = selectedTargets.length - 1;
    syncSelectorInputFromTargets();
    renderSelectedOverlays();
    updatePickerBar();
    notifyStatus(`已选中 #${selectedTargets.length}: ${clipText(selectedTargets[activeTargetIndex].selector, 56)}`);
  }

  function addPickedElementIfMissing(target, childTrail = []) {
    if (!uiRefs || !target || !target.isConnected) return;
    const existingIdx = selectedTargets.findIndex((item) => item.el === target);
    if (existingIdx >= 0) {
      activeTargetIndex = existingIdx;
      syncSelectorInputFromTargets();
      return;
    }
    if (selectedTargets.length >= 20) return;
    selectedTargets.push(buildTargetRecord(target, childTrail));
    activeTargetIndex = selectedTargets.length - 1;
    syncSelectorInputFromTargets();
    renderSelectedOverlays();
    updatePickerBar();
  }

  function commitPickedElement(target, options = { keepTrail: false, flash: false }) {
    if (!uiRefs || !target || !target.isConnected) return;
    const preservedTrail = options.keepTrail ? [...lastPickedChildTrail] : [...pickerChildTrail];
    if (pickerActive) {
      setPickerMode(false);
    }
    const record = buildTargetRecord(target, preservedTrail);
    if (selectedTargets.length > 0 && activeTargetIndex >= 0 && activeTargetIndex < selectedTargets.length) {
      selectedTargets[activeTargetIndex] = record;
    } else {
      selectedTargets = [record];
      activeTargetIndex = 0;
    }
    syncSelectorInputFromTargets();
    if (options.flash) {
      flashHighlightElement(target, 1200);
    }
    notifyStatus(`已锁定: ${clipText(record.selector, 64)}`);
    if (!options.flash) {
      uiRefs.goalInput.focus();
    }
  }

  function adjustLockedElement(direction) {
    if (!uiRefs) return;
    const base = resolveCurrentTargetElement();
    if (!base) {
      notifyStatus('请先拾取元素或输入有效选择器后再微调层级', true);
      return;
    }
    if (base !== lastPickedEl) {
      lastPickedEl = base;
      lastPickedChildTrail = [];
    }
    let nextEl = null;
    if (direction === 'up') {
      nextEl = getNavParent(base);
      if (!nextEl) {
        notifyStatus('已到达顶层容器 (body)，无法继续向上', true);
        return;
      }
      lastPickedChildTrail.push(base);
    } else if (direction === 'down') {
      while (lastPickedChildTrail.length > 0) {
        const prevChild = lastPickedChildTrail.pop();
        if (prevChild && prevChild.isConnected) {
          nextEl = prevChild;
          break;
        }
      }
      if (!nextEl) {
        nextEl = getNavFirstChild(base);
      }
      if (!nextEl) {
        notifyStatus('当前元素无可选子元素，无法继续向下', true);
        return;
      }
    }
    if (nextEl) {
      commitPickedElement(nextEl, { keepTrail: true, flash: true });
    }
  }

  function stepPickerHierarchy(direction) {
    if (!pickerActive || !uiRefs) return false;
    if (!pickerCurrentTarget || !pickerCurrentTarget.isConnected) {
      notifyStatus('请先将鼠标移至目标网页元素上再调整层级');
      return false;
    }
    let nextEl = null;
    if (direction === 'up') {
      nextEl = getNavParent(pickerCurrentTarget);
      if (!nextEl) {
        notifyStatus('已到达顶层容器 (body)，点击或按 Enter 锁定');
        return false;
      }
      pickerChildTrail.push(pickerCurrentTarget);
      pickerCurrentTarget = nextEl;
      pickerDepthOffset += 1;
    } else if (direction === 'down') {
      while (pickerChildTrail.length > 0) {
        const popped = pickerChildTrail.pop();
        if (popped && popped.isConnected) {
          nextEl = popped;
          break;
        }
      }
      if (!nextEl) {
        nextEl = getNavFirstChild(pickerCurrentTarget);
      }
      if (!nextEl) {
        notifyStatus('当前节点已是最深可见子元素，点击或按 Enter 锁定');
        return false;
      }
      pickerCurrentTarget = nextEl;
      pickerDepthOffset -= 1;
    } else if (direction === 'prev' || direction === 'next') {
      nextEl = getNavSibling(pickerCurrentTarget, direction === 'next' ? 1 : -1);
      if (!nextEl) {
        notifyStatus('当前层级无更多同级兄弟元素');
        return false;
      }
      pickerChildTrail = [];
      pickerCurrentTarget = nextEl;
    }

    // 每次切换层级成功后，把防抖中心锚点更新到当前最新光标位置
    pickerAnchorX = pickerPointerX;
    pickerAnchorY = pickerPointerY;
    renderHighlightForElement(pickerCurrentTarget, pickerDepthOffset, true);
    notifyStatus(`预览层级: ${clipText(computeSelector(pickerCurrentTarget), 56)} (点击或 Enter 锁定)`);
    return true;
  }

  function markPickerEventHandled(ev) {
    if (!ev || typeof ev !== 'object') return false;
    if (handledPickerEvents.has(ev)) return true;
    handledPickerEvents.add(ev);
    return false;
  }

  function isInsideHarness(event) {
    const path = typeof event.composedPath === 'function' ? event.composedPath() : [];
    return path.some((n) => n && n.nodeType === 1 && n.getAttribute?.('data-ag-harness') === 'root');
  }

  function findTargetAtPoint(ev) {
    const path = typeof ev.composedPath === 'function' ? ev.composedPath() : [ev.target];
    const fromPath = path.find(isNavigableElement);
    if (fromPath) return fromPath;
    if (typeof document.elementsFromPoint === 'function' && Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)) {
      const hitList = document.elementsFromPoint(ev.clientX, ev.clientY);
      return hitList.find(isNavigableElement) || null;
    }
    return null;
  }

  function onPickerScroll() {
    if (!pickerActive || !uiRefs) return;
    renderSelectedOverlays();
    if (pickerCurrentTarget && pickerCurrentTarget.isConnected) {
      renderHighlightForElement(pickerCurrentTarget, pickerDepthOffset, true);
    }
  }

  function onPickerMouseMove(ev) {
    if (!pickerActive || !uiRefs) return;
    if (markPickerEventHandled(ev)) return;
    if (isInsideHarness(ev)) {
      hideHighlight();
      return;
    }

    if (Number.isFinite(ev.clientX)) pickerPointerX = ev.clientX;
    if (Number.isFinite(ev.clientY)) pickerPointerY = ev.clientY;
    pickerShiftHeld = Boolean(ev.shiftKey);

    const rawTarget = findTargetAtPoint(ev);
    if (!rawTarget) return;

    if (pickerCurrentTarget && pickerCurrentTarget.isConnected) {
      // 规则 A：按住 Shift 拨滚轮期间完全冻结目标重置，防止手部微颤/位移刷掉橙色层级
      if (pickerShiftHeld) {
        renderHighlightForElement(pickerCurrentTarget, pickerDepthOffset, true);
        return;
      }
      // 规则 B：已切过层级后使用 48px 宽容锚点防抖；仅松开 Shift 且移开锚点 >= 48px 命中新元素才恢复蓝色跟随
      if (pickerDepthOffset !== 0 || pickerCurrentTarget !== pickerBaseTarget) {
        const dist = Math.hypot(pickerPointerX - pickerAnchorX, pickerPointerY - pickerAnchorY);
        if (rawTarget === pickerBaseTarget || dist < 48) {
          renderHighlightForElement(pickerCurrentTarget, pickerDepthOffset, true);
          return;
        }
      }
    }

    pickerBaseTarget = rawTarget;
    pickerCurrentTarget = rawTarget;
    pickerChildTrail = [];
    pickerDepthOffset = 0;
    pickerAnchorX = pickerPointerX;
    pickerAnchorY = pickerPointerY;
    renderHighlightForElement(pickerCurrentTarget, 0, true);
  }

  function onPickerWheel(ev) {
    if (!pickerActive || !uiRefs) return;
    if (markPickerEventHandled(ev)) return;
    if (isInsideHarness(ev)) return;
    // 普通滚轮完全放行给目标网页翻页滚动；仅按住 Shift + 滚轮时拦截并切换父/子节点
    if (!ev.shiftKey) return;

    if (Number.isFinite(ev.clientX)) pickerPointerX = ev.clientX;
    if (Number.isFinite(ev.clientY)) pickerPointerY = ev.clientY;
    pickerShiftHeld = true;

    if (!pickerCurrentTarget || !pickerCurrentTarget.isConnected) {
      const rawTarget = findTargetAtPoint(ev);
      if (rawTarget) {
        pickerBaseTarget = rawTarget;
        pickerCurrentTarget = rawTarget;
        pickerChildTrail = [];
        pickerDepthOffset = 0;
        pickerAnchorX = pickerPointerX;
        pickerAnchorY = pickerPointerY;
      }
    }
    if (!pickerCurrentTarget) return;

    ev.preventDefault();
    ev.stopImmediatePropagation();

    // ponytail: Windows Chrome 按住 Shift 滚鼠标滚轮会自动将 deltaY 转为 deltaX，且部分鼠标驱动使用 deltaMode=1(按行)；统一取主轴并按像素归一化，再配合 45ms 冷却防止触控板暴走
    const dx = Number(ev.deltaX) || 0;
    const dy = Number(ev.deltaY) || 0;
    const rawDelta = Math.abs(dy) >= Math.abs(dx) ? dy : dx;
    if (rawDelta === 0) return;
    const modeScale = ev.deltaMode === 1 ? 32 : (ev.deltaMode === 2 ? 120 : 1);
    const normalizedDelta = rawDelta * modeScale;

    if (pickerWheelAccum !== 0 && Math.sign(normalizedDelta) !== Math.sign(pickerWheelAccum)) {
      pickerWheelAccum = 0;
    }
    pickerWheelAccum += normalizedDelta;
    const now = Date.now();
    if (Math.abs(pickerWheelAccum) < 20 || now - pickerLastWheelStepTs < 45) return;
    const dir = pickerWheelAccum < 0 ? 'up' : 'down';
    pickerWheelAccum = 0;
    pickerLastWheelStepTs = now;
    stepPickerHierarchy(dir);
  }

  function onPickerKeyDown(ev) {
    if (!pickerActive || !uiRefs) return;
    if (markPickerEventHandled(ev)) return;
    if (ev.key === 'Shift') {
      if (!pickerShiftHeld) {
        pickerShiftHeld = true;
        if (pickerCurrentTarget && pickerCurrentTarget.isConnected) {
          renderHighlightForElement(pickerCurrentTarget, pickerDepthOffset, true);
        }
        notifyStatus('已按住 Shift：上下滚动滚轮切换父/子容器，左键或 Enter 锁定');
      }
      return;
    }
    if (ev.key === 'ArrowUp') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      stepPickerHierarchy('up');
    } else if (ev.key === 'ArrowDown') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      stepPickerHierarchy('down');
    } else if (ev.key === 'ArrowLeft') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      stepPickerHierarchy('prev');
    } else if (ev.key === 'ArrowRight') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      stepPickerHierarchy('next');
    } else if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopImmediatePropagation();
      if (pickerCurrentTarget && pickerCurrentTarget.isConnected) {
        addPickedElementIfMissing(pickerCurrentTarget, pickerChildTrail);
      }
      setPickerMode(false);
    }
  }

  function onPickerKeyUp(ev) {
    if (!pickerActive || !uiRefs) return;
    if (markPickerEventHandled(ev)) return;
    if (ev.key === 'Shift') {
      pickerShiftHeld = false;
      if (pickerCurrentTarget && pickerCurrentTarget.isConnected) {
        renderHighlightForElement(pickerCurrentTarget, pickerDepthOffset, true);
      }
    }
  }

  function onPickerMouseDown(ev) {
    if (!pickerActive || !uiRefs) return;
    if (markPickerEventHandled(ev)) return;
    if (isInsideHarness(ev)) return;
    // 防止用户按住 Shift+滚轮后直接左键锁定时触发浏览器 Shift+点击大片划词选区或页面菜单
    ev.preventDefault();
  }

  function onPickerClick(ev) {
    if (!pickerActive || !uiRefs) return;
    if (markPickerEventHandled(ev)) return;
    if (isInsideHarness(ev)) return;
    ev.preventDefault();
    ev.stopImmediatePropagation();

    const fallbackTarget = findTargetAtPoint(ev);
    const target = pickerCurrentTarget && pickerCurrentTarget.isConnected ? pickerCurrentTarget : fallbackTarget;
    if (!target) return;
    togglePickedElement(target, pickerChildTrail);
  }

  function getPickerListenerTargets() {
    const out = [];
    for (const t of [pageWindow, document.documentElement, document]) {
      if (t && !out.includes(t)) out.push(t);
    }
    return out;
  }

  function setPickerMode(enable) {
    ensurePanelMounted();
    if (!uiRefs) return;
    pickerActive = Boolean(enable);
    const targets = getPickerListenerTargets();
    if (pickerActive) {
      pickerBaseTarget = null;
      pickerCurrentTarget = null;
      pickerChildTrail = [];
      pickerDepthOffset = 0;
      pickerAnchorX = 0;
      pickerAnchorY = 0;
      pickerShiftHeld = false;
      handledPickerEvents = new WeakSet();
      pickerWheelAccum = 0;
      pickerLastWheelStepTs = 0;
      uiRefs.pickBtn.textContent = '取消(Esc)';
      uiRefs.pickBtn.classList.add('ag-btn-pick-active');
      if (panelVisible && !uiRefs.panelContainer.classList.contains('ag-hidden')) {
        panelHiddenByPicker = true;
        uiRefs.panelContainer.classList.add('ag-hidden');
      }
      uiRefs.pickerBar.classList.remove('ag-hidden');
      updatePickerBar();
      renderSelectedOverlays();
      if (panelHost?.shadowRoot?.activeElement && typeof panelHost.shadowRoot.activeElement.blur === 'function') {
        panelHost.shadowRoot.activeElement.blur();
      }
      if (document.activeElement && typeof document.activeElement.blur === 'function') {
        document.activeElement.blur();
      }
      // 同时绑定原生 unsafeWindow + document.documentElement + document 捕获阶段，并用 WeakSet 对同一次 Event 去重，规避沙箱 Proxy 篡改 options
      for (const target of targets) {
        target.addEventListener('mousemove', onPickerMouseMove, true);
        target.addEventListener('wheel', onPickerWheel, { capture: true, passive: false });
        target.addEventListener('keydown', onPickerKeyDown, true);
        target.addEventListener('keyup', onPickerKeyUp, true);
        target.addEventListener('mousedown', onPickerMouseDown, true);
        target.addEventListener('click', onPickerClick, true);
      }
      document.addEventListener('scroll', onPickerScroll, { capture: true, passive: true });
      window.addEventListener('resize', onPickerScroll, { passive: true });
      notifyStatus('悬停元素：点击可多选添加/取消；Shift+滚轮或↑↓切层级，Enter/完成返回面板');
    } else {
      uiRefs.pickBtn.textContent = '拾取元素';
      uiRefs.pickBtn.classList.remove('ag-btn-pick-active');
      uiRefs.pickerBar.classList.add('ag-hidden');
      uiRefs.selectedOverlayLayer.textContent = '';
      hideHighlight();
      pickerBaseTarget = null;
      pickerCurrentTarget = null;
      pickerChildTrail = [];
      pickerDepthOffset = 0;
      pickerShiftHeld = false;
      pickerWheelAccum = 0;
      for (const target of targets) {
        target.removeEventListener('mousemove', onPickerMouseMove, true);
        target.removeEventListener('wheel', onPickerWheel, { capture: true });
        target.removeEventListener('keydown', onPickerKeyDown, true);
        target.removeEventListener('keyup', onPickerKeyUp, true);
        target.removeEventListener('mousedown', onPickerMouseDown, true);
        target.removeEventListener('click', onPickerClick, true);
      }
      document.removeEventListener('scroll', onPickerScroll, { capture: true });
      window.removeEventListener('resize', onPickerScroll);
      if (panelHiddenByPicker) {
        panelHiddenByPicker = false;
        if (panelVisible) {
          uiRefs.panelContainer.classList.remove('ag-hidden');
          uiRefs.goalInput.focus();
        }
      }
    }
  }

  /** 打开面板时静默检测本地是否有新版 harness.user.js，避免旧缓存脚本造成困惑 */
  function checkLocalHarnessVersion() {
    if (versionChecked || !uiRefs || typeof GM_xmlhttpRequest !== 'function') return;
    versionChecked = true;
    try {
      const installUrl = `${getBridgeUrl()}/install/harness.user.js`;
      GM_xmlhttpRequest({
        method: 'GET',
        url: installUrl,
        timeout: 3000,
        onload(resp) {
          if (resp.status !== 200 || !resp.responseText) return;
          const m = resp.responseText.match(/@version\s+([0-9A-Za-z._-]+)/);
          const remoteVer = m ? m[1].trim() : '';
          if (remoteVer && remoteVer !== HARNESS_VERSION && uiRefs?.updateLink) {
            uiRefs.updateLink.href = installUrl;
            uiRefs.updateLink.textContent = `升级 v${remoteVer}`;
            uiRefs.updateLink.classList.remove('ag-hidden');
            notifyStatus(`发现本地新版桥接脚本 v${remoteVer}（当前页面为 v${HARNESS_VERSION}），请点右上角升级并刷新网页`);
          }
        },
        onerror() {},
        ontimeout() {},
      });
    } catch {
      // 忽略版本检查异常
    }
  }

  function togglePanelVisibility(forceState) {
    ensurePanelMounted();
    if (!uiRefs) return;
    panelVisible = typeof forceState === 'boolean' ? forceState : !panelVisible;
    if (panelVisible) {
      uiRefs.sessionInput.value = activeSessionId;
      uiRefs.taskModeSelect.value = getSelectedTaskMode();
      uiRefs.syncTaskModeUi();
      uiRefs.modelSelect.value = getSelectedModel();
      if (!pickerActive) {
        uiRefs.panelContainer.classList.remove('ag-hidden');
        uiRefs.goalInput.focus();
      }
      checkLocalHarnessVersion();
      fetchSessionStateOnce(0).catch(() => {});
      startSessionStateSyncLoop();
    } else {
      panelHiddenByPicker = false;
      setPickerMode(false);
      uiRefs.panelContainer.classList.add('ag-hidden');
    }
  }

  // 全局快捷键：Alt + Shift + S 唤起/收起多轮采集面板；Esc 退出拾取或关闭面板
  window.addEventListener(
    'keydown',
    (ev) => {
      if (ev.altKey && ev.shiftKey && (ev.code === 'KeyS' || ev.key === 'S' || ev.key === 's')) {
        ev.preventDefault();
        ev.stopPropagation();
        togglePanelVisibility();
        return;
      }
      if (ev.key === 'Escape') {
        if (pickerActive) {
          ev.preventDefault();
          setPickerMode(false);
        } else if (panelVisible) {
          ev.preventDefault();
          togglePanelVisibility(false);
        }
      }
    },
    true
  );

  // 注册油猴扩展菜单入口
  if (typeof GM_registerMenuCommand === 'function') {
    try {
      GM_registerMenuCommand('打开/关闭 Antigravity 采集面板 (Alt+Shift+S)', () => {
        togglePanelVisibility();
      });
    } catch {
      // 忽略部分无菜单环境的调用异常
    }
  }
})();
