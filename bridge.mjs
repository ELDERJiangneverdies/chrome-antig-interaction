#!/usr/bin/env node
/**
 * 浏览器交互与网页脚本（含油猴沙箱 / 非沙箱直操 / Playwright 等）本地零依赖中转服务与 CLI
 * 仅依赖 Node.js 内置标准库：node:http, node:fs/promises, node:crypto, node:path, node:assert/strict
 */

import http from 'node:http';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';

const ROOT_DIR = import.meta.dirname;
const SELF_PATH = fileURLToPath(import.meta.url);
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = Number(process.env.BRIDGE_PORT || 4317);
const MAX_BODY_BYTES = 256 * 1024; // 严格限制单次传输体积 ≤ 256KB，防止内存与上下文膨胀
const MAX_ROUNDS = 3; // 单任务自动迭代上限护栏

const VALID_SOURCES = new Set(['harness-picker', 'devtools-console', 'devtools-ext', 'mcp-comment', 'console-direct']);
const VALID_MODES = new Set(['run', 'probe', 'exec']);
const VALID_RUN_AT = new Set(['document-start', 'document-end', 'document-idle']);
const VALID_CLEANUP = new Set(['hook', 'reload']);
const SAFE_SCRIPT_NAME_RE = /^[a-zA-Z0-9._-]+\.user\.js$/;
const SAFE_ARTIFACT_NAME_RE = /^[a-zA-Z0-9._-]+\.(py|mjs|cjs|js|ts|sh|ps1|json|md)$/;

/** 通用任务模式白名单：保留油猴沙箱闭环，同时支持非沙箱直接操作浏览器与 Playwright/其他网页脚本 */
export const TASK_MODES = [
  { id: 'auto', label: '通用自动（AI 按需求路由）' },
  { id: 'direct', label: '直接操作浏览器（非沙箱）' },
  { id: 'userscript', label: '油猴脚本（沙箱闭环）' },
  { id: 'script', label: '网页脚本（Playwright / 其他）' },
];
export const DEFAULT_TASK_MODE = 'auto';
const TASK_MODE_MAP = new Map(TASK_MODES.map((m) => [m.id, m]));

/** 校验并解析任务模式 */
export function resolveTaskMode(rawMode, { allowEmpty = true } = {}) {
  if (rawMode === undefined || rawMode === null || String(rawMode).trim() === '') {
    if (allowEmpty) return null;
    throw Object.assign(new Error('缺少任务模式 taskMode'), { statusCode: 400 });
  }
  const key = String(rawMode).trim().toLowerCase();
  const preset = TASK_MODE_MAP.get(key);
  if (!preset) {
    throw Object.assign(
      new Error(`非法任务模式 taskMode="${clip(rawMode, 40)}"，仅允许: ${TASK_MODES.map((m) => m.id).join(', ')}`),
      { statusCode: 400 }
    );
  }
  return preset;
}

/** Antigravity 桌面版全部 Orchestrator 规划器模型（3 系列 10 档，含 Claude Opus 5.5） */
export const ORCHESTRATOR_MODELS = [
  { id: 'orchestrator:gemini-4-neon-low', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (Low)', planner: 'Gemini 4 Neon (Low)' },
  { id: 'orchestrator:gemini-4-neon-medium', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (Medium)', planner: 'Gemini 4 Neon (Medium)' },
  { id: 'orchestrator:gemini-4-neon-high', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (High)', planner: 'Gemini 4 Neon (High)' },
  { id: 'orchestrator:gemini-4-neon-xhigh', group: 'Gemini 4 Neon', label: 'Orchestrator · Gemini 4 Neon (Extra)', planner: 'Gemini 4 Neon (XHigh)' },
  { id: 'orchestrator:gemini-4-carbon-low', group: 'Gemini 4 Carbon', label: 'Orchestrator · Gemini 4 Carbon (Low)', planner: 'Gemini 4 Carbon (Low)' },
  { id: 'orchestrator:gemini-4-carbon-medium', group: 'Gemini 4 Carbon', label: 'Orchestrator · Gemini 4 Carbon (Medium)', planner: 'Gemini 4 Carbon (Medium)' },
  { id: 'orchestrator:gemini-4-carbon-high', group: 'Gemini 4 Carbon', label: 'Orchestrator · Gemini 4 Carbon (High)', planner: 'Gemini 4 Carbon (High)' },
  { id: 'orchestrator:claude-opus-5-5-low', group: 'Claude Opus 5.5', label: 'Orchestrator · Claude Opus 5.5 (Low)', planner: 'Claude Opus 5.5 (Low)' },
  { id: 'orchestrator:claude-opus-5-5-medium', group: 'Claude Opus 5.5', label: 'Orchestrator · Claude Opus 5.5 (Medium)', planner: 'Claude Opus 5.5 (Medium)' },
  { id: 'orchestrator:claude-opus-5-5-high', group: 'Claude Opus 5.5', label: 'Orchestrator · Claude Opus 5.5 (High)', planner: 'Claude Opus 5.5 (High)' },
];
export const DEFAULT_ORCHESTRATOR_MODEL_ID = 'orchestrator:gemini-4-neon-high';
const ORCHESTRATOR_MODEL_MAP = new Map(ORCHESTRATOR_MODELS.map((m) => [m.id, m]));

/** 校验并解析桌面版 Orchestrator 模型白名单 */
function resolveOrchestratorModel(rawModel, { allowEmpty = true } = {}) {
  if (rawModel === undefined || rawModel === null || String(rawModel).trim() === '') {
    if (allowEmpty) return null;
    throw Object.assign(new Error('缺少模型选项 model，仅允许桌面版 Orchestrator 模型'), { statusCode: 400 });
  }
  const key = String(rawModel).trim();
  const preset = ORCHESTRATOR_MODEL_MAP.get(key);
  if (!preset) {
    throw Object.assign(
      new Error(`非法模型选项 model="${clip(rawModel, 80)}"，仅允许桌面版 Orchestrator 模型`),
      { statusCode: 400 }
    );
  }
  return preset;
}

/** 构造传递给 agy CLI 的模型与 --settings 参数（实测需通过 --settings 注入 orchestrator.planner，不可叠加 --model 覆盖） */
export function buildAgyModelArgs({ selectedModel, agyModel, agySettings } = {}) {
  const sModel = selectedModel ? String(selectedModel).trim() : '';
  const aModel = agyModel ? String(agyModel).trim() : '';
  let orchPreset = (sModel ? ORCHESTRATOR_MODEL_MAP.get(sModel) : null)
    || (aModel ? ORCHESTRATOR_MODEL_MAP.get(aModel) : null);

  if (!orchPreset && aModel) {
    const legacyArgs = ['--model', aModel];
    if (agySettings) {
      legacyArgs.push('--settings', String(agySettings));
    } else {
      legacyArgs.push('--dangerously-skip-permissions');
    }
    return legacyArgs;
  }

  if (!orchPreset) {
    orchPreset = ORCHESTRATOR_MODEL_MAP.get(DEFAULT_ORCHESTRATOR_MODEL_ID);
  }

  const rawSettings = agySettings !== undefined && agySettings !== null ? String(agySettings).trim() : '';
  const hasExternalSettings = rawSettings.length > 0;
  let baseSettings = {};
  if (hasExternalSettings) {
    try {
      const jsonText = rawSettings.startsWith('{') ? rawSettings : fsSync.readFileSync(rawSettings, 'utf8');
      const parsed = JSON.parse(jsonText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        baseSettings = parsed;
      }
    } catch (err) {
      throw new Error(`解析外部 agySettings 失败: ${err?.message || String(err)}`);
    }
  }

  const merged = {
    ...baseSettings,
    model: 'Orchestrator (Neon)',
    orchestrator: {
      ...(baseSettings.orchestrator && typeof baseSettings.orchestrator === 'object' ? baseSettings.orchestrator : {}),
      planner: orchPreset.planner,
    },
  };
  const args = ['--settings', JSON.stringify(merged)];
  if (!hasExternalSettings) {
    args.push('--dangerously-skip-permissions');
  }
  return args;
}

/** 字符串安全截断，控制单轮增量 Token 开销 */
function clip(val, maxLen) {
  const str = typeof val === 'string' ? val : String(val ?? '');
  return str.length <= maxLen ? str : `${str.slice(0, maxLen - 1)}…`;
}

/** 移除对象中值为 undefined 的键，保持落盘 JSON 紧凑 */
function compactObject(obj) {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}

/** 由目标 URL 推导默认油猴 @match 规则 */
function deriveMatchPattern(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return `${u.origin}/*`;
  } catch {
    return '*://*/*';
  }
}

/** HTML 特殊字符转义，防止状态页输出文件名时产生注入 */
function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 校验页面 URL 是否命中油猴 @match 规则（按协议/主机/路径严格比对，杜绝子串误匹配） */
export function matchesUrlPattern(pageUrl, matchPattern) {
  let parsedUrl;
  try {
    parsedUrl = new URL(String(pageUrl || ''));
  } catch {
    return false;
  }
  const urlScheme = parsedUrl.protocol.slice(0, -1).toLowerCase();
  const isHttp = urlScheme === 'http' || urlScheme === 'https';

  const normalizedPattern = String(matchPattern || '').trim();
  if (!normalizedPattern || normalizedPattern === '*://*/*' || normalizedPattern === '<all_urls>') {
    return isHttp;
  }

  const m = normalizedPattern.match(/^(\*|https?):\/\/([^/]+)(\/.*)?$/i);
  if (!m) return false;
  const [, rawScheme, rawHost, rawPath = '/*'] = m;
  const scheme = rawScheme.toLowerCase();
  if (scheme === '*') {
    if (!isHttp) return false;
  } else if (urlScheme !== scheme) {
    return false;
  }

  const patternHost = rawHost.toLowerCase();
  const urlHost = parsedUrl.host.toLowerCase();
  if (patternHost !== '*') {
    if (patternHost.startsWith('*.')) {
      const baseDomain = patternHost.slice(2);
      if (urlHost !== baseDomain && !urlHost.endsWith(`.${baseDomain}`)) {
        return false;
      }
    } else if (urlHost !== patternHost) {
      return false;
    }
  }

  const pathRegexStr = `^${rawPath.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`;
  const pathRe = new RegExp(pathRegexStr);
  const urlPathWithSearch = `${parsedUrl.pathname}${parsedUrl.search}`;
  return pathRe.test(urlPathWithSearch) || pathRe.test(parsedUrl.pathname);
}

/** 生成默认会话 ID */
function generateSessionId() {
  const now = new Date();
  const ymd = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  ].join('');
  const suffix = crypto.randomBytes(2).toString('hex');
  return `sess-${ymd}-${suffix}`;
}

/** 解析本机 agy 可执行文件路径 */
function resolveAgyBin(explicitBin) {
  if (explicitBin) return explicitBin;
  if (process.env.BRIDGE_AGY_BIN) return process.env.BRIDGE_AGY_BIN;
  const candidate = path.join(process.env.LOCALAPPDATA || '', 'agy', 'bin', 'agy.exe');
  if (candidate && fsSync.existsSync(candidate)) return candidate;
  return 'agy';
}

/** 解析本机可用浏览器可执行文件路径（用于 --new-window 打开独立 CLI 对话窗口） */
function resolveBrowserExecutable() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fsSync.existsSync(p)) return p;
  }
  return null;
}

/** 直接打开一个新的独立浏览器窗口显示 Antigravity CLI 对话 */
function openNewBrowserWindow(url) {
  try {
    if (process.platform === 'win32') {
      const browserBin = resolveBrowserExecutable();
      if (browserBin) {
        const child = spawn(browserBin, ['--new-window', url], {
          detached: true,
          windowsHide: true,
          stdio: 'ignore',
        });
        child.unref();
        return { opened: true, url };
      }
      const fallback = spawn('cmd.exe', ['/c', 'start', '""', url], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      fallback.unref();
      return { opened: true, url };
    }
    if (process.platform === 'darwin') {
      const child = spawn('open', ['-na', 'Google Chrome', '--args', '--new-window', url], {
        detached: true,
        stdio: 'ignore',
      });
      child.unref();
      return { opened: true, url };
    }
    const child = spawn('xdg-open', [url], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { opened: true, url };
  } catch (err) {
    return { opened: false, url, error: err?.message || String(err) };
  }
}

/** 根据页面 URL 与 sessionId 推导合法英文短名 slug */
function deriveSlugFromSpec(spec, sessionId) {
  let hostPart = 'userscript';
  try {
    if (spec?.url) {
      hostPart = new URL(spec.url).hostname.replace(/^www\./, '').replace(/[^a-zA-Z0-9]+/g, '-');
    }
  } catch {
    hostPart = 'userscript';
  }
  hostPart = hostPart.replace(/^-+|-+$/g, '').slice(0, 28) || 'userscript';
  const tail = String(sessionId || spec?.sessionId || '')
    .replace(/[^a-zA-Z0-9]+/g, '')
    .slice(-4)
    .toLowerCase();
  return tail ? `${hostPart}-${tail}` : hostPart;
}

/** 构造唤醒 agy CLI 的通用前置提示词（按 taskMode 路由：通用自动 / 非沙箱直接操作 / 油猴沙箱 / Playwright 等脚本） */
export function buildAgentPrompt({ spec, resumeConversationId, port, workspaceDir, distDir }) {
  const latestTurn = Array.isArray(spec?.turns) && spec.turns.length > 0
    ? spec.turns[spec.turns.length - 1]
    : null;
  const turnNo = latestTurn?.turn || spec?.turns?.length || 1;
  const modePreset = resolveTaskMode(latestTurn?.taskMode || spec?.taskMode, { allowEmpty: true })
    || TASK_MODE_MAP.get(DEFAULT_TASK_MODE);
  const effectiveMode = modePreset.id;
  const candidatePath = path.join(workspaceDir, 'candidate.json');
  const specPath = path.join(workspaceDir, 'latest_spec.json');
  const submitCmd = `node bridge.mjs submit --port ${port} --workspace "${workspaceDir}" --wait 20000`;
  const distCmd = `node bridge.mjs build-dist --port ${port} --workspace "${workspaceDir}" --dist "${distDir}" --slug <英文短名> --name "<简短中文名>"`;

  if (!resumeConversationId) {
    const header = [
      `你是 Antigravity 浏览器交互与网页脚本通用执行器。当前为后台自动唤醒模式，会话 sessionId=${spec.sessionId}（第 ${turnNo} 轮，任务模式=${modePreset.label} [${effectiveMode}]）。`,
      `1. 先读取 ${specPath}（重点核对 taskMode、url、turns[] 最新需求、多选目标 targets[]、targetSelector、outerHTMLSnippet、composedPath 与 devtoolsAiSummary），并参考 .agents/skills/userscript-bridge-loop/SKILL.md 的多模式规范。`,
    ];

    if (effectiveMode === 'direct') {
      return [
        ...header,
        '2. 当前为【直接操作浏览器（非沙箱）】模式：直接根据需求操作浏览器完成任务，严禁改写为油猴脚本或执行 build-dist 打包 .user.js。',
        '3. 跨页浏览、点击、输入、数据提取等优先直接使用 chrome-devtools-mcp 或内置 browser 子代理操作真实浏览器；若只需在当前已登录网页执行即时 DOM/交互动作，也可将执行包写入 ' + `${candidatePath}（mode="exec"，verifyCode 可选，不要手填 candidateId，严禁 innerHTML/outerHTML 拼接；只读探查用 mode="probe"），再执行：${submitCmd}。`,
        '4. 若遇登录鉴权、验证码/反爬校验、支付或不可逆敏感操作，必须立即暂停并清晰汇报给用户，严禁绕过。',
        '5. 最后用 1~3 句简体中文总结已完成的浏览器操作与关键结果证据。',
      ].join('\n');
    }

    if (effectiveMode === 'userscript') {
      return [
        ...header,
        `2. 当前为【油猴脚本（沙箱闭环）】模式：编写候选执行包写入 ${candidatePath}（不要手填 candidateId；严禁 innerHTML/outerHTML 拼接；新增节点必须带 data-ag-task=AG_SESSION_ID 且用 __agRegisterCleanup 注册清理；mode="run" 时必填有效 verifyCode）。`,
        `3. 若目标节点不确定可先发一轮 mode="probe"（输出 ≤1500 字符）；否则直接执行命令将候选脚本推到当前网页油猴沙箱实测：${submitCmd}（最多 3 轮熔断）。`,
        `4. 当 passed===true 且 runtimeExceptions/consoleErrors 为空后，立即执行：${distCmd} 打包正式 .user.js 脚本。`,
        '5. 最后用 1~2 句简体中文总结改动要点与验收证据。',
      ].join('\n');
    }

    if (effectiveMode === 'script') {
      return [
        ...header,
        '2. 当前为【网页脚本（Playwright / 其他）】模式：不要打包成油猴 .user.js（除非用户明确要求）。结合采集到的 url、targets[]、HTML 与样式，编写可直接运行的自动化或网页脚本；未指定框架时优先使用 Python Playwright（本机已预装 Python playwright 与 Chromium），用户指定 Node Playwright、Puppeteer、CDP、Console 片段或 Bookmarklet 时按指定技术栈实现。',
        `3. 若页面动态结构尚不明朗，可先向 ${candidatePath} 写入只读 mode="probe" 探针并通过 ${submitCmd} 摸清当前页 DOM，再编写正式脚本。`,
        `4. 将生成的脚本落盘到 ${distDir}/<英文短名>.<扩展名>（或用户指定路径，如 .py / .mjs / .js），并至少运行一次本地语法或安全冒烟校验（如 python -m py_compile 或 node --check，必要时带无害检查）。`,
        '5. 最后用简体中文说明脚本文件路径、运行方式与验证结果。',
      ].join('\n');
    }

    // auto 通用智能路由
    return [
      ...header,
      '2. 当前为【通用自动】模式，严禁把所有需求都强行当成油猴脚本。请根据 turns[] 最新 userGoal 自动选择唯一最合适通路：',
      `   - 【通路 A｜非沙箱直接操作浏览器】（默认适用一次性页面操作、跨页浏览、批量点击/填表、信息查询提取）：优先使用 chrome-devtools-mcp 或内置 browser 子代理直接操作浏览器；若需复用当前已登录页面做即时动作，可写入 ${candidatePath}（mode="exec"，verifyCode 可选，不填 candidateId，不用 innerHTML/outerHTML）并执行 ${submitCmd}，不要打包 .user.js。`,
      `   - 【通路 B｜油猴脚本沙箱闭环】（仅当用户明确要写油猴/Tampermonkey 脚本或持久化注入当前站点时）：写入 ${candidatePath}（mode="run"，不填 candidateId，禁用 innerHTML/outerHTML，新增节点带 data-ag-task=AG_SESSION_ID 并用 __agRegisterCleanup 清理，必填 verifyCode），执行 ${submitCmd}（最多 3 轮熔断），passed===true 且无异常后执行 ${distCmd}。`,
      `   - 【通路 C｜Playwright / 其他网页脚本】（当用户要写 Playwright、Puppeteer、CDP、Console/Bookmarklet 或独立网页脚本时）：可先用只读 mode="probe" 补采页面结构，将脚本保存到 ${distDir}/<英文短名>.<扩展名>（本机已预装 Python playwright 与 Chromium）并完成语法/冒烟校验，不要打包 .user.js。`,
      '3. 遇登录、验证码/反爬校验、支付或不可逆敏感操作时立即暂停汇报，严禁绕过。',
      '4. 最后用简洁简体中文总结选用的模式、执行结果/产物路径与关键证据。',
    ].join('\n');
  }

  const followHeader = `同会话 ${spec.sessionId} 收到第 ${turnNo} 轮用户追问（当前模式=${modePreset.label} [${effectiveMode}]），请先读取 ${specPath} 最新 turns[]（目标选择器: ${latestTurn?.targetSelector || '未指定'}，若包含 targets[] 请一并处理；需求: ${clip(latestTurn?.userGoal || '', 400)}）。`;
  if (effectiveMode === 'direct') {
    return [
      followHeader,
      `继续在非沙箱环境下直接操作浏览器完成本轮需求（chrome-devtools-mcp / browser 子代理，或当前页写入 ${candidatePath} 的 mode="exec" 执行 ${submitCmd}），不要打包 .user.js。`,
      '最后用 1~2 句简体中文总结本轮操作与结果证据。',
    ].join('\n');
  }
  if (effectiveMode === 'userscript') {
    return [
      followHeader,
      `基于前序油猴方案增量修改，将更新后的候选执行包写入 ${candidatePath}（round 请设为 1 或 ≤3，保持同一 sessionId，mode="run" 必填 verifyCode）。`,
      `执行实测命令：${submitCmd}`,
      `实测 passed===true 后重新打包正式脚本：${distCmd}`,
      '最后仅用 1~2 句简体中文总结本轮修改与验收证据。',
    ].join('\n');
  }
  if (effectiveMode === 'script') {
    return [
      followHeader,
      `基于已有脚本做增量修改（如需补采当前页结构可先发 mode="probe" 执行 ${submitCmd}），更新 ${distDir} 下的脚本文件并重新运行语法/冒烟校验（不要打包 .user.js）。`,
      '最后用简洁简体中文总结脚本修改要点、路径与校验结果。',
    ].join('\n');
  }
  return [
    followHeader,
    `按本轮需求继续或切换合适通路执行（非沙箱直接操作浏览器 / 仅在明确需要油猴持久化时写 ${candidatePath} 跑 ${submitCmd} 并 ${distCmd} / 编写或更新 ${distDir} 下的 Playwright 等脚本并校验）。`,
    '最后用简洁简体中文总结本轮执行通路、产物或结果证据。',
  ].join('\n');
}

/** 将 agy stream-json 的工具调用转为简明中文进度文案 */
function describeAgyToolStep(toolName, params) {
  const name = String(toolName || '').trim();
  const rawCmd = String(params?.CommandLine || params?.command || '');
  const rawPath = String(params?.Path || params?.TargetFile || params?.path || '');
  if (name === 'run_command' || name === 'Bash') {
    if (rawCmd.includes('submit')) return '正在推送指令至当前网页执行…';
    if (rawCmd.includes('build-dist')) return '正在打包正式油猴脚本…';
    if (/py_compile|--check|playwright|pytest/i.test(rawCmd)) return '正在校验/运行网页脚本…';
    if (rawCmd.includes('spec')) return '正在读取本轮采集规格…';
    return 'AI 正在执行本地验证命令…';
  }
  if (name === 'write_file' || name === 'edit_file' || name === 'write_to_file' || name === 'replace_file_content') {
    if (rawPath.includes('candidate.json')) return '正在编写候选页面执行包…';
    if (/dist[\\/].*\.(py|mjs|cjs|js|ts)$/i.test(rawPath)) return '正在编写网页自动化脚本…';
  }
  if (name === 'read_file' || name === 'view_file') {
    if (rawPath.includes('latest_spec.json')) return '正在读取网页采集规格…';
  }
  if (name === 'invoke_subagent' || /chrome-devtools|navigate|click|fill|snapshot|screenshot/i.test(name)) {
    return 'AI 正在直接操作浏览器…';
  }
  return `AI 正在执行 ${name || '工具'}…`;
}

/** 终止子进程树（兼容 Windows） */
function terminateChildTree(child) {
  if (!child || child.killed || !child.pid) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.unref();
    } else {
      child.kill('SIGTERM');
    }
  } catch {
    // 忽略已退出进程异常
  }
}

/** 内置 agy CLI 无头执行器（stream-json 解析） */
async function runAgyCliRunner({
  agyBin,
  agyModel,
  agySettings,
  agyTimeoutSec,
  selectedModel,
  spec,
  resumeConversationId,
  port,
  workspaceDir,
  distDir,
  onEvent,
  onLog,
  signal,
}) {
  const promptText = buildAgentPrompt({ spec, resumeConversationId, port, workspaceDir, distDir });
  const args = [
    '-p',
    promptText,
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--print-timeout',
    `${agyTimeoutSec}s`,
  ];
  if (resumeConversationId) {
    args.push('-r', resumeConversationId);
  }
  args.push(...buildAgyModelArgs({ selectedModel, agyModel, agySettings }));

  return await new Promise((resolve) => {
    const child = spawn(agyBin, args, {
      cwd: ROOT_DIR,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdoutBuf = '';
    let stderrBuf = '';
    let conversationId = resumeConversationId || null;
    let accumulatedText = '';
    let finalResponse = '';
    let deniedActions = [];
    let resultStatus = '';
    let settled = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve(outcome);
    };

    const onAbort = () => {
      terminateChildTree(child);
      finish({
        ok: false,
        cancelled: true,
        conversationId,
        summary: '已由用户中止本轮执行',
      });
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return;
      onLog?.(`[agy] ${line}`);
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        return;
      }
      if (obj.event === 'init') {
        if (obj.conversation_id) conversationId = obj.conversation_id;
        onEvent?.({ type: 'init', conversationId, model: obj.init?.model || '' });
        return;
      }
      if (obj.event === 'step_update' && obj.step_update) {
        const su = obj.step_update;
        if (su.conversation_id && !conversationId) conversationId = su.conversation_id;
        if (su.step_type === 'tool' && su.state === 'ACTIVE') {
          const text = describeAgyToolStep(su.tool_name, su.tool_info?.parameters);
          const rawDetail = su.tool_info?.parameters?.CommandLine
            || su.tool_info?.parameters?.command
            || su.tool_info?.parameters?.Path
            || su.tool_info?.parameters?.TargetFile
            || su.tool_info?.parameters?.path
            || '';
          const detail = rawDetail ? clip(String(rawDetail).replace(/\s+/g, ' ').trim(), 140) : '';
          onEvent?.({ type: 'tool', toolName: su.tool_name, text, detail });
        } else if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
          accumulatedText += su.text_delta;
          onEvent?.({ type: 'delta', text: accumulatedText });
        }
        return;
      }
      if (obj.event === 'result' && obj.result) {
        const r = obj.result;
        if (r.conversation_id) conversationId = r.conversation_id;
        resultStatus = String(r.status || '');
        if (typeof r.response === 'string' && r.response.trim()) {
          finalResponse = r.response.trim();
        }
        if (Array.isArray(r.denied_actions) && r.denied_actions.length > 0) {
          deniedActions = r.denied_actions;
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8');
      let nlIdx = stdoutBuf.indexOf('\n');
      while (nlIdx >= 0) {
        const line = stdoutBuf.slice(0, nlIdx);
        stdoutBuf = stdoutBuf.slice(nlIdx + 1);
        handleLine(line);
        nlIdx = stdoutBuf.indexOf('\n');
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrBuf = clip(`${stderrBuf}${text}`, 1200);
      onLog?.(`[agy:err] ${text.trim()}`);
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        cancelled: false,
        conversationId,
        summary: '',
        error: `启动 agy 失败: ${err.message}`,
      });
    });

    child.on('close', (code) => {
      if (stdoutBuf.trim()) handleLine(stdoutBuf);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      const summary = clip((finalResponse || accumulatedText).trim(), 4000);
      if (deniedActions.length > 0) {
        finish({
          ok: false,
          cancelled: false,
          conversationId,
          summary,
          error: `agy 权限受限 (${deniedActions.map((d) => d.display_name || d.action).join(', ')})`,
        });
        return;
      }
      if (code !== 0 || (resultStatus && resultStatus !== 'SUCCESS')) {
        finish({
          ok: false,
          cancelled: false,
          conversationId,
          summary,
          error: clip(stderrBuf.trim() || `agy 异常退出 (code=${code}, status=${resultStatus || 'UNKNOWN'})`, 500),
        });
        return;
      }
      finish({
        ok: true,
        cancelled: false,
        conversationId,
        summary,
      });
    });
  });
}

/** 原子写入 JSON（兼容 Windows 文件锁回退） */
async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fs.writeFile(tmpPath, payload, 'utf8');
  try {
    await fs.rename(tmpPath, filePath);
  } catch {
    // ponytail: Windows 下目标文件被防病毒或编辑器瞬时占用时 rename 可能报 EPERM，回退直接覆写并清理临时文件
    await fs.writeFile(filePath, payload, 'utf8');
    await fs.unlink(tmpPath).catch(() => {});
  }
}

/** 读取 JSON 文件，不存在则返回 null */
async function readJsonIfExists(filePath) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/** 读取或初始化持久化鉴权 Token */
export async function ensureToken(workspaceDir, explicitToken) {
  if (explicitToken) return explicitToken;
  if (process.env.BRIDGE_TOKEN) return process.env.BRIDGE_TOKEN.trim();
  const tokenFile = path.join(workspaceDir, '.bridge_token');
  try {
    const existing = (await fs.readFile(tokenFile, 'utf8')).trim();
    if (existing.length >= 16) return existing;
  } catch (err) {
    if (!err || err.code !== 'ENOENT') throw err;
  }
  await fs.mkdir(workspaceDir, { recursive: true });
  const token = crypto.randomBytes(24).toString('hex');
  await fs.writeFile(tokenFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
  return token;
}

/** 常量时间比对 X-Bridge-Token，防御时序探测 */
function verifyToken(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false;
  const a = Buffer.from(provided.trim(), 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.byteLength !== b.byteLength || a.byteLength === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

/** 读取并限制 HTTP JSON 请求体 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        reject(Object.assign(new Error(`请求体超过上限 (${MAX_BODY_BYTES} bytes)`), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8').trim();
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(Object.assign(new Error('非法 JSON 请求体'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

/** 发送无 CORS 头的 JSON 响应（严禁附加 Access-Control-Allow-* 头，阻断普通网页 fetch） */
function sendJson(res, statusCode, payload) {
  if (res.writableEnded) return;
  const body = JSON.stringify(payload, null, 2);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

/** 校验结果对象是否匹配查询过滤条件 */
function matchesResultFilter(result, filter) {
  if (!result) return false;
  if (filter.candidateId && result.candidateId !== filter.candidateId) return false;
  if (filter.sessionId && result.sessionId !== filter.sessionId) return false;
  if (filter.round !== undefined && Number(result.round) !== Number(filter.round)) return false;
  if (filter.mode && result.mode !== filter.mode) return false;
  if (filter.afterTimestamp && result.timestamp && result.timestamp <= filter.afterTimestamp) return false;
  return true;
}

/** 规范化单条采集轮次（Turn） */
function normalizeTurn(input, turnNumber) {
  const source = input.source || 'harness-picker';
  if (!VALID_SOURCES.has(source)) {
    throw Object.assign(
      new Error(`非法采集源 source="${source}"，仅允许: ${[...VALID_SOURCES].join(', ')}`),
      { statusCode: 400 }
    );
  }
  const normalizedTargets = Array.isArray(input.targets)
    ? input.targets
        .slice(0, 20)
        .map((t) => {
          if (!t || typeof t !== 'object') return null;
          const selector = clip(t.selector ?? t.targetSelector ?? '', 400).trim();
          const outerHTMLSnippet = clip(t.outerHTMLSnippet ?? '', 1000);
          if (!selector && !outerHTMLSnippet) return null;
          return compactObject({
            selector,
            outerHTMLSnippet,
            composedPath: Array.isArray(t.composedPath) && t.composedPath.length > 0
              ? t.composedPath.slice(0, 12).map((s) => clip(s, 160))
              : undefined,
            computedStyles: t.computedStyles ? clip(t.computedStyles, 380) : undefined,
          });
        })
        .filter(Boolean)
    : [];

  let targetSelector = clip(input.targetSelector ?? '', 1500).trim();
  if (!targetSelector && normalizedTargets.length > 0) {
    targetSelector = clip(normalizedTargets.map((t) => t.selector).filter(Boolean).join(', '), 1500);
  }
  const userGoal = clip(input.userGoal ?? '', 8000).trim();
  if (!targetSelector && !userGoal && normalizedTargets.length === 0) {
    throw Object.assign(new Error('targetSelector 与 userGoal 不能同时为空'), { statusCode: 400 });
  }
  const outerHTMLSnippet = clip(
    input.outerHTMLSnippet ?? normalizedTargets[0]?.outerHTMLSnippet ?? '',
    1200
  );
  const rawPath = Array.isArray(input.composedPath) && input.composedPath.length > 0
    ? input.composedPath
    : normalizedTargets[0]?.composedPath;
  const parsedTaskMode = resolveTaskMode(input.taskMode, { allowEmpty: true });

  return compactObject({
    turn: turnNumber,
    source,
    taskMode: parsedTaskMode?.id,
    targetSelector,
    targets: normalizedTargets.length > 0 ? normalizedTargets : undefined,
    outerHTMLSnippet,
    composedPath: Array.isArray(rawPath) && rawPath.length > 0
      ? rawPath.slice(0, 12).map((s) => clip(s, 160))
      : undefined,
    frameUrl: input.frameUrl ? clip(input.frameUrl, 500) : undefined,
    allFrames: input.allFrames ? true : undefined,
    devtoolsAiSummary: clip(input.devtoolsAiSummary ?? '', 1500),
    userGoal,
    timestamp: input.timestamp || new Date().toISOString(),
  });
}

/** 拼装正式可安装的 .user.js 内容 */
export function buildUserscriptContent({ slug, name, description, spec, candidate }) {
  if (!candidate || !candidate.scriptCode) {
    throw new Error('缺少有效的 candidate.scriptCode，无法构建正式油猴脚本');
  }
  const scriptName = name || `Antigravity Custom Script (${slug})`;
  const latestTurn = Array.isArray(spec?.turns) && spec.turns.length > 0
    ? spec.turns[spec.turns.length - 1]
    : null;
  const desc = description || latestTurn?.userGoal || `由 Antigravity 自动验收生成的油猴脚本 (${slug})`;
  const matchPattern = spec?.matchPattern || (spec?.url ? deriveMatchPattern(spec.url) : '*://*/*');
  const runAt = candidate.runAt || spec?.runAt || 'document-idle';
  const grants = Array.isArray(candidate.grants) && candidate.grants.length > 0
    ? candidate.grants
    : ['none'];
  const needAllFrames = Array.isArray(spec?.turns) && spec.turns.some((t) => t.allFrames === true);

  const headerLines = [
    '// ==UserScript==',
    `// @name         ${scriptName.replace(/[\r\n]+/g, ' ')}`,
    '// @namespace    https://antigravity.local/userscripts',
    '// @version      1.0.0',
    `// @description  ${clip(desc.replace(/[\r\n]+/g, ' '), 200)}`,
    `// @match        ${matchPattern}`,
    `// @run-at       ${runAt}`,
  ];
  if (!needAllFrames) {
    headerLines.push('// @noframes');
  }
  for (const g of grants) {
    headerLines.push(`// @grant        ${g}`);
  }
  headerLines.push('// ==/UserScript==', '');

  const body = [
    '(function () {',
    "  'use strict';",
    `  const AG_SESSION_ID = ${JSON.stringify(candidate.sessionId || slug)};`,
    '  const __agRegisterCleanup = () => {};',
    '',
    candidate.scriptCode.trim(),
    '})();',
    '',
  ].join('\n');

  return `${headerLines.join('\n')}\n${body}`;
}

/** 渲染内置 Antigravity CLI 实时对话独立窗口 HTML（使用独立内存 X-Console-Token 鉴权，绝不暴露 X-Bridge-Token） */
function renderConsolePageHtml({
  consoleToken,
  models = ORCHESTRATOR_MODELS,
  defaultModel = DEFAULT_ORCHESTRATOR_MODEL_ID,
  taskModes = TASK_MODES,
  defaultTaskMode = DEFAULT_TASK_MODE,
}) {
  const tokenJson = JSON.stringify(consoleToken);
  const modelsJson = JSON.stringify(models);
  const defaultModelJson = JSON.stringify(defaultModel);
  const taskModesJson = JSON.stringify(taskModes);
  const defaultTaskModeJson = JSON.stringify(defaultTaskMode);
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Antigravity CLI 实时对话窗口</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: #0b0f19;
    color: #e2e8f0;
    font: 13px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif;
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    padding: 10px 16px;
    background: #111827;
    border-bottom: 1px solid #1e293b;
  }
  .brand { display: flex; align-items: center; gap: 10px; min-width: 0; }
  .dot {
    width: 10px; height: 10px; border-radius: 999px; flex: none; background: #64748b;
  }
  .dot.running { background: #3b82f6; box-shadow: 0 0 0 4px rgba(59,130,246,.25); }
  .dot.passed { background: #22c55e; }
  .dot.error { background: #ef4444; }
  .title { font-weight: 700; font-size: 14px; color: #60a5fa; }
  .phase { font-size: 12px; color: #cbd5e1; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 420px; }
  .meta-bar {
    display: flex; flex-wrap: wrap; gap: 12px; align-items: center;
    padding: 6px 16px; background: #0f172a; border-bottom: 1px solid #1e293b;
    font-size: 12px; color: #94a3b8;
  }
  .meta-bar code {
    background: #1e293b; color: #e2e8f0; padding: 1px 6px; border-radius: 4px;
    font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11px;
  }
  .actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  button, .btn-link {
    cursor: pointer; border: 1px solid #334155; border-radius: 6px;
    padding: 5px 11px; font: 600 12px/1.3 system-ui, -apple-system, sans-serif;
    background: #1e293b; color: #e2e8f0; text-decoration: none; display: inline-flex; align-items: center; gap: 4px;
  }
  button:hover, .btn-link:hover { background: #334155; }
  button:disabled { opacity: .55; cursor: not-allowed; }
  .btn-primary { background: #2563eb; border-color: #1d4ed8; color: #fff; }
  .btn-primary:hover { background: #1d4ed8; }
  .btn-danger { background: #dc2626; border-color: #b91c1c; color: #fff; }
  .btn-danger:hover { background: #b91c1c; }
  .btn-install { background: #16a34a; border-color: #15803d; color: #fff; }
  .btn-install:hover { background: #15803d; }
  .model-select {
    background: #0b0f19; color: #e2e8f0; border: 1px solid #334155; border-radius: 6px;
    padding: 5px 8px; font: 600 12px/1.3 system-ui, -apple-system, sans-serif; max-width: 275px;
  }
  .model-select:focus { outline: 1px solid #3b82f6; border-color: #3b82f6; }
  .hidden { display: none !important; }
  .chat-scroll {
    flex: 1; overflow-y: auto; padding: 16px; display: flex; flex-direction: column; gap: 14px;
    max-width: 980px; width: 100%; margin: 0 auto;
  }
  .empty {
    margin: auto; text-align: center; color: #94a3b8; padding: 32px;
    border: 1px dashed #334155; border-radius: 10px; background: #111827;
  }
  .turn-group { display: flex; flex-direction: column; gap: 8px; }
  .msg-user {
    align-self: flex-end; max-width: 86%;
    background: #1e3a5f; border: 1px solid #2563eb; border-radius: 10px; padding: 10px 12px;
  }
  .msg-head {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    font-size: 11px; color: #93c5fd; margin-bottom: 6px;
  }
  .msg-body { white-space: pre-wrap; word-break: break-word; color: #f8fafc; }
  .chips { display: flex; flex-wrap: wrap; gap: 5px; margin-top: 8px; }
  .chip {
    background: #0f172a; border: 1px solid #334155; border-radius: 999px;
    padding: 1px 8px; font: 11px/1.4 ui-monospace, Consolas, monospace; color: #cbd5e1;
  }
  .msg-ai {
    align-self: flex-start; width: 100%;
    background: #111827; border: 1px solid #1e293b; border-radius: 10px; padding: 10px 12px;
  }
  .msg-ai .msg-head { color: #94a3b8; }
  .ev-list { display: flex; flex-direction: column; gap: 4px; margin-bottom: 6px; }
  .ev-row { display: flex; gap: 8px; font-size: 12px; color: #cbd5e1; }
  .ev-time { color: #64748b; font-family: ui-monospace, Consolas, monospace; flex: none; }
  .ev-text { word-break: break-word; }
  .reply-box {
    margin-top: 8px; padding: 9px 11px; border-radius: 8px;
    background: #0f1f17; border: 1px solid #14532d; color: #dcfce7;
    white-space: pre-wrap; word-break: break-word;
  }
  .reply-box.err { background: #2a1215; border-color: #7f1d1d; color: #fecaca; }
  .reply-box.streaming { background: #0f172a; border-color: #1d4ed8; color: #dbeafe; }
  .result-box {
    margin-top: 8px; padding: 7px 10px; border-radius: 6px;
    background: #0b1120; border: 1px solid #334155; font-size: 12px; color: #cbd5e1;
    white-space: pre-wrap; word-break: break-word;
  }
  details.raw-log {
    margin: 0 auto 8px; max-width: 980px; width: calc(100% - 32px);
    background: #0f172a; border: 1px solid #1e293b; border-radius: 8px; padding: 6px 10px;
  }
  details.raw-log summary { cursor: pointer; font-size: 12px; color: #94a3b8; }
  details.raw-log pre {
    margin: 6px 0 0; max-height: 180px; overflow: auto; font-size: 11px;
    color: #94a3b8; white-space: pre-wrap; word-break: break-all;
  }
  .composer {
    border-top: 1px solid #1e293b; background: #111827; padding: 10px 16px;
  }
  .composer-inner {
    max-width: 980px; margin: 0 auto; display: flex; gap: 8px; align-items: flex-end;
  }
  textarea {
    flex: 1; min-height: 46px; max-height: 140px; resize: vertical;
    background: #0b0f19; color: #f1f5f9; border: 1px solid #334155; border-radius: 8px;
    padding: 8px 10px; font: 13px/1.45 system-ui, -apple-system, sans-serif;
  }
  textarea:focus { outline: 1px solid #3b82f6; border-color: #3b82f6; }
</style>
</head>
<body>
  <div class="topbar">
    <div class="brand">
      <span id="dot" class="dot"></span>
      <span class="title">Antigravity CLI 实时对话窗口</span>
      <span id="phase" class="phase">正在连接…</span>
    </div>
    <div class="actions">
      <select id="taskModeSelect" class="model-select" aria-label="任务模式" title="选择执行模式"></select>
      <select id="modelSelect" class="model-select" aria-label="选择模型" title="选择桌面版 Orchestrator 模型"></select>
      <button id="cancelBtn" class="btn-danger hidden" type="button">中止本轮</button>
      <button id="rerunBtn" class="hidden" type="button">重新执行</button>
      <a id="installLink" class="btn-link btn-install hidden" target="_blank" rel="noopener noreferrer"></a>
      <button id="buildBtn" class="btn-install hidden" type="button">打包并安装</button>
    </div>
  </div>
  <div class="meta-bar">
    <span>会话：<code id="sessCode">-</code></span>
    <span>模式：<code id="modeCode">-</code></span>
    <span>页面：<code id="urlCode">-</code></span>
    <span>模型：<code id="modelCode">-</code></span>
    <span>CLI 会话：<code id="convCode">-</code> <button id="copyResumeBtn" class="hidden" type="button" style="padding:1px 6px;font-size:11px;">复制 agy -r</button></span>
  </div>
  <div id="chatScroll" class="chat-scroll"></div>
  <details class="raw-log">
    <summary>查看原始 agy 执行日志 (agent_run.log)</summary>
    <pre id="rawLogPre">暂无日志</pre>
  </details>
  <div class="composer">
    <div class="composer-inner">
      <textarea id="followupInput" placeholder="直接输入任务指令（操作浏览器 / 写 Playwright 或网页脚本 / 写油猴脚本）或追问继续 (Ctrl+Enter 发送)"></textarea>
      <button id="sendBtn" class="btn-primary" type="button">发送指令</button>
    </div>
  </div>
<script>
(() => {
  'use strict';
  const CONSOLE_TOKEN = ${tokenJson};
  const ORCHESTRATOR_MODELS = ${modelsJson};
  const DEFAULT_MODEL = ${defaultModelJson};
  const TASK_MODES = ${taskModesJson};
  const DEFAULT_TASK_MODE = ${defaultTaskModeJson};
  const MODEL_STORAGE_KEY = 'ag_console_model';
  const TASK_MODE_STORAGE_KEY = 'ag_console_task_mode';
  const dotEl = document.getElementById('dot');
  const phaseEl = document.getElementById('phase');
  const taskModeSelect = document.getElementById('taskModeSelect');
  const modelSelect = document.getElementById('modelSelect');
  const cancelBtn = document.getElementById('cancelBtn');
  const rerunBtn = document.getElementById('rerunBtn');
  const installLink = document.getElementById('installLink');
  const buildBtn = document.getElementById('buildBtn');
  const sessCode = document.getElementById('sessCode');
  const modeCode = document.getElementById('modeCode');
  const urlCode = document.getElementById('urlCode');
  const modelCode = document.getElementById('modelCode');
  const convCode = document.getElementById('convCode');
  const copyResumeBtn = document.getElementById('copyResumeBtn');
  const chatScroll = document.getElementById('chatScroll');
  const rawLogPre = document.getElementById('rawLogPre');
  const followupInput = document.getElementById('followupInput');
  const sendBtn = document.getElementById('sendBtn');

  let lastSeq = -1;
  let currentConvId = '';
  let currentSessionId = new URLSearchParams(location.search).get('session') || '';
  let userPickedModel = false;
  let userPickedTaskMode = false;

  const isValidModel = (id) => ORCHESTRATOR_MODELS.some((m) => m.id === id);
  const findModelLabel = (id) => ORCHESTRATOR_MODELS.find((m) => m.id === id)?.label || '';
  const isValidTaskMode = (id) => TASK_MODES.some((m) => m.id === id);
  const findTaskModeLabel = (id) => TASK_MODES.find((m) => m.id === id)?.label || '';
  (() => {
    for (const tm of TASK_MODES) {
      const opt = document.createElement('option');
      opt.value = tm.id;
      opt.textContent = tm.label;
      taskModeSelect.appendChild(opt);
    }
    let savedMode = '';
    try { savedMode = localStorage.getItem(TASK_MODE_STORAGE_KEY) || ''; } catch {}
    taskModeSelect.value = isValidTaskMode(savedMode) ? savedMode : DEFAULT_TASK_MODE;
  })();
  taskModeSelect.addEventListener('change', () => {
    userPickedTaskMode = true;
    try { localStorage.setItem(TASK_MODE_STORAGE_KEY, taskModeSelect.value); } catch {}
  });
  (() => {
    const groups = new Map();
    for (const m of ORCHESTRATOR_MODELS) {
      if (!groups.has(m.group)) {
        const og = document.createElement('optgroup');
        og.label = m.group;
        groups.set(m.group, og);
        modelSelect.appendChild(og);
      }
      const opt = document.createElement('option');
      opt.value = m.id;
      opt.textContent = m.label;
      groups.get(m.group).appendChild(opt);
    }
    let saved = '';
    try { saved = localStorage.getItem(MODEL_STORAGE_KEY) || ''; } catch {}
    modelSelect.value = isValidModel(saved) ? saved : DEFAULT_MODEL;
  })();
  modelSelect.addEventListener('change', () => {
    userPickedModel = true;
    try { localStorage.setItem(MODEL_STORAGE_KEY, modelSelect.value); } catch {}
  });

  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  };
  const fmtTime = (iso) => {
    if (!iso) return '--:--:--';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '--:--:--';
    return [d.getHours(), d.getMinutes(), d.getSeconds()].map((x) => String(x).padStart(2, '0')).join(':');
  };
  async function api(method, path, body) {
    const headers = { 'X-Console-Token': CONSOLE_TOKEN };
    if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';
    const res = await fetch(path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
    return data;
  }

  function render(payload) {
    const spec = payload?.spec || null;
    const st = payload?.state || null;
    const turns = Array.isArray(spec?.turns) ? spec.turns : [];
    const events = Array.isArray(st?.events) ? st.events : [];
    const status = st?.status || 'idle';
    const isRunning = status === 'running';
    if (st?.sessionId) currentSessionId = st.sessionId;
    else if (spec?.sessionId) currentSessionId = spec.sessionId;

    dotEl.className = 'dot ' + (isRunning ? 'running' : (status === 'passed' ? 'passed' : ((status === 'failed' || status === 'error') ? 'error' : '')));
    phaseEl.textContent = st?.phase || (turns.length ? ('共 ' + turns.length + ' 轮') : '等待需求指令…');
    sessCode.textContent = currentSessionId || '-';
    const activeTaskMode = st?.taskMode || spec?.taskMode || '';
    modeCode.textContent = st?.taskModeLabel || findTaskModeLabel(activeTaskMode) || '-';
    if (!userPickedTaskMode && activeTaskMode && isValidTaskMode(activeTaskMode)) {
      taskModeSelect.value = activeTaskMode;
    }
    urlCode.textContent = spec?.url || '-';
    const activeModelId = st?.model || spec?.model || '';
    modelCode.textContent = st?.modelLabel || findModelLabel(activeModelId) || '-';
    if (!userPickedModel && activeModelId && isValidModel(activeModelId)) {
      modelSelect.value = activeModelId;
    }
    currentConvId = st?.agyConversationId || '';
    convCode.textContent = currentConvId || '-';
    copyResumeBtn.classList.toggle('hidden', !currentConvId);

    cancelBtn.classList.toggle('hidden', !isRunning);
    const canRerun = !isRunning && turns.length > 0 && (status === 'failed' || status === 'error' || status === 'cancelled' || (status === 'idle' && !st?.lastSummary));
    rerunBtn.classList.toggle('hidden', !canRerun);
    sendBtn.disabled = isRunning;

    const canBuildUserscript = st?.lastResult?.passed === true
      && st?.lastResult?.mode === 'run'
      && !isRunning
      && (!activeTaskMode || activeTaskMode === 'userscript' || activeTaskMode === 'auto');
    if (st?.distScript?.installUrl) {
      installLink.href = st.distScript.installUrl;
      installLink.textContent = '⬇ 一键永久安装 (' + (st.distScript.fileName || 'script.user.js') + ')';
      installLink.classList.remove('hidden');
      buildBtn.classList.add('hidden');
    } else if (canBuildUserscript) {
      installLink.classList.add('hidden');
      buildBtn.classList.remove('hidden');
    } else {
      installLink.classList.add('hidden');
      buildBtn.classList.add('hidden');
    }

    if (typeof payload?.recentLog === 'string' && payload.recentLog.trim()) {
      rawLogPre.textContent = payload.recentLog;
    }

    const prevBottom = Math.abs(chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight) < 60;
    chatScroll.textContent = '';
    if (turns.length === 0 && events.length === 0) {
      chatScroll.appendChild(el('div', 'empty', '尚未收到需求。可直接在下方输入指令（直操浏览器 / 写 Playwright 等脚本），或在网页按 Alt+Shift+S 拾取元素后提交。'));
      return;
    }

    const activeTurn = Number(st?.activeTurn || turns.length || 1);
    const turnEvents = new Map();
    for (const ev of events) {
      const tNo = Number(ev.turn || activeTurn || 1);
      if (!turnEvents.has(tNo)) turnEvents.set(tNo, []);
      turnEvents.get(tNo).push(ev);
    }

    const renderList = turns.length > 0 ? turns : [{ turn: 1, userGoal: '(未读取到 turns)', targetSelector: '' }];
    for (const t of renderList) {
      const group = el('div', 'turn-group');
      const userCard = el('div', 'msg-user');
      const head = el('div', 'msg-head');
      head.appendChild(el('span', '', '第 ' + t.turn + ' 轮需求 · ' + (t.source || 'harness-picker')));
      head.appendChild(el('span', '', fmtTime(t.timestamp)));
      userCard.appendChild(head);
      userCard.appendChild(el('div', 'msg-body', t.userGoal || '(无文本需求)'));
      const targetChips = Array.isArray(t.targets) && t.targets.length > 0
        ? t.targets.map((x) => x.selector).filter(Boolean)
        : (t.targetSelector ? [t.targetSelector] : []);
      if (targetChips.length > 0) {
        const chipsBox = el('div', 'chips');
        targetChips.forEach((sel, idx) => chipsBox.appendChild(el('span', 'chip', '#' + (idx + 1) + ' ' + sel)));
        userCard.appendChild(chipsBox);
      }
      if (t.devtoolsAiSummary) {
        userCard.appendChild(el('div', 'result-box', t.devtoolsAiSummary));
      }
      group.appendChild(userCard);

      const evs = turnEvents.get(t.turn) || [];
      const turnReply = st?.turnReplies?.[String(t.turn)] || (t.turn === activeTurn ? st?.lastSummary : '');
      const isCurrentTurn = t.turn === activeTurn;
      if (evs.length > 0 || turnReply || (isCurrentTurn && (st?.streamingReply || st?.lastResult))) {
        const aiCard = el('div', 'msg-ai');
        const aiHead = el('div', 'msg-head');
        aiHead.appendChild(el('span', '', 'Antigravity CLI 执行过程 (Turn ' + t.turn + ')'));
        aiHead.appendChild(el('span', '', isCurrentTurn ? (st?.phase || '') : '已完成'));
        aiCard.appendChild(aiHead);
        if (evs.length > 0) {
          const evList = el('div', 'ev-list');
          for (const ev of evs) {
            const row = el('div', 'ev-row');
            row.appendChild(el('span', 'ev-time', fmtTime(ev.at)));
            row.appendChild(el('span', 'ev-text', ev.text || ''));
            evList.appendChild(row);
          }
          aiCard.appendChild(evList);
        }
        if (isCurrentTurn && isRunning && st?.streamingReply) {
          aiCard.appendChild(el('div', 'reply-box streaming', st.streamingReply));
        } else if (turnReply) {
          const isErr = isCurrentTurn && (status === 'error' || status === 'failed');
          aiCard.appendChild(el('div', isErr ? 'reply-box err' : 'reply-box', turnReply));
        }
        if (isCurrentTurn && st?.lastResult) {
          const r = st.lastResult;
          const prefix = r.mode === 'exec' ? '页面直接操作' : (r.mode === 'probe' ? '定向探针' : '沙箱验收');
          const lines = [prefix + ': ' + (r.passed ? '通过 ✓' : '未通过 ✗') + (r.evidence ? ' · ' + r.evidence : '')];
          if (r.probeOutput) lines.push('输出摘要: ' + r.probeOutput);
          if (Array.isArray(r.runtimeExceptions) && r.runtimeExceptions.length) lines.push('运行时异常: ' + r.runtimeExceptions.join('; '));
          if (Array.isArray(r.consoleErrors) && r.consoleErrors.length) lines.push('控制台错误: ' + r.consoleErrors.join('; '));
          aiCard.appendChild(el('div', 'result-box', lines.join('\\n')));
        }
        group.appendChild(aiCard);
      }
      chatScroll.appendChild(group);
    }
    if (prevBottom) chatScroll.scrollTop = chatScroll.scrollHeight;
  }

  copyResumeBtn.addEventListener('click', () => {
    if (!currentConvId) return;
    navigator.clipboard?.writeText('agy -r ' + currentConvId).catch(() => {});
    phaseEl.textContent = '已复制: agy -r ' + currentConvId;
  });
  cancelBtn.addEventListener('click', async () => {
    cancelBtn.disabled = true;
    try {
      const data = await api('POST', '/console/api/cancel', {});
      render({ spec: null, state: data.state });
    } catch (e) { phaseEl.textContent = '中止失败: ' + e.message; }
    finally { cancelBtn.disabled = false; }
  });
  rerunBtn.addEventListener('click', async () => {
    rerunBtn.disabled = true;
    try {
      await api('POST', '/console/api/run', { sessionId: currentSessionId, model: modelSelect.value, taskMode: taskModeSelect.value });
      const snap = await api('GET', '/console/api/state');
      render(snap);
    } catch (e) { phaseEl.textContent = '重跑失败: ' + e.message; }
    finally { rerunBtn.disabled = false; }
  });
  buildBtn.addEventListener('click', async () => {
    buildBtn.disabled = true;
    try {
      await api('POST', '/console/api/build-dist', {});
      const snap = await api('GET', '/console/api/state');
      render(snap);
    } catch (e) { phaseEl.textContent = '打包失败: ' + e.message; }
    finally { buildBtn.disabled = false; }
  });
  const sendFollowup = async () => {
    const text = followupInput.value.trim();
    if (!text) return;
    sendBtn.disabled = true;
    try {
      await api('POST', '/console/api/followup', {
        sessionId: currentSessionId,
        userGoal: text,
        model: modelSelect.value,
        taskMode: taskModeSelect.value,
      });
      followupInput.value = '';
      const snap = await api('GET', '/console/api/state');
      render(snap);
    } catch (e) {
      phaseEl.textContent = '发送失败: ' + e.message;
    } finally {
      sendBtn.disabled = false;
    }
  };
  sendBtn.addEventListener('click', sendFollowup);
  followupInput.addEventListener('keydown', (ev) => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
      ev.preventDefault();
      sendFollowup();
    }
  });

  async function loop() {
    while (true) {
      try {
        const qs = new URLSearchParams();
        if (lastSeq >= 0) {
          qs.set('afterSeq', String(lastSeq));
          qs.set('waitMs', '15000');
        }
        const data = await api('GET', '/console/api/state' + (qs.toString() ? ('?' + qs.toString()) : ''));
        if (data?.state?.seq !== undefined) lastSeq = Number(data.state.seq);
        if (data.changed !== false) render(data);
      } catch (e) {
        phaseEl.textContent = '连接重试中: ' + e.message;
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }
  loop();
})();
</script>
</body>
</html>`;
}

/**
 * 创建本地中转 HTTP 服务实例
 * ponytail: 采用单工作区 JSON 文件落盘 + 内存挂起队列唤醒，省去 SQLite/WebSocket 依赖；天花板为单机单并发会话，多并行窗口升级路径为按 sessionId 分目录存储
 */
export async function createBridgeServer(options = {}) {
  const workspaceDir = options.workspaceDir || path.join(ROOT_DIR, 'workspace');
  const distDir = options.distDir || path.join(ROOT_DIR, 'dist');
  const harnessPath = options.harnessPath || path.join(ROOT_DIR, 'harness.user.js');
  const host = options.host || DEFAULT_HOST;
  const port = options.port ?? DEFAULT_PORT;
  const token = await ensureToken(workspaceDir, options.token);

  const autoRunEnabled = Boolean(options.autoRun);
  const agyBin = resolveAgyBin(options.agyBin);
  const agyModel = options.agyModel ?? (process.env.BRIDGE_AGY_MODEL || '');
  const defaultModelId = ORCHESTRATOR_MODEL_MAP.has(agyModel) ? agyModel : DEFAULT_ORCHESTRATOR_MODEL_ID;
  const agySettings = options.agySettings ?? (process.env.BRIDGE_AGY_SETTINGS || '');
  const agyTimeoutSec = Math.max(30, Number(options.agyTimeoutSec ?? (process.env.BRIDGE_AGY_TIMEOUT_SEC || 240)));
  const customAgentRunner = typeof options.agentRunner === 'function' ? options.agentRunner : null;
  const openCliWindow = options.openCliWindow !== undefined
    ? Boolean(options.openCliWindow)
    : (!customAgentRunner && process.env.BRIDGE_OPEN_CLI_WINDOW !== '0');
  const openWindowFn = typeof options.openWindowFn === 'function' ? options.openWindowFn : openNewBrowserWindow;
  // 独立内存控制台令牌，仅用于 /console 窗口同源交互，绝不泄露持久化 X-Bridge-Token
  const consoleToken = crypto.randomBytes(24).toString('hex');
  let lastConsolePollAt = 0;

  const specFile = path.join(workspaceDir, 'latest_spec.json');
  const candidateFile = path.join(workspaceDir, 'candidate.json');
  const resultFile = path.join(workspaceDir, 'latest_result.json');
  const stateFile = path.join(workspaceDir, 'session_state.json');
  const agentLogFile = path.join(workspaceDir, 'agent_run.log');

  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.mkdir(distDir, { recursive: true });

  let actualPort = port;

  /** @type {Set<{ after: string, pageUrl: string, sessionId: string, visible: boolean, dispatch: (candidate: any) => void }>} */
  const candidateWaiters = new Set();
  /** @type {Set<(result: any) => boolean>} */
  const resultWaiters = new Set();
  /** @type {Set<(state: any) => boolean>} */
  const stateWaiters = new Set();
  /** @type {Set<(spec: any) => boolean>} */
  const specWaiters = new Set();

  // 记录已派发给浏览器标签页的 candidateId，防止同域多个标签页重复抢单执行覆盖结果
  const dispatchedCandidateIds = new Set();
  const markCandidateDispatched = (candidateId) => {
    dispatchedCandidateIds.add(candidateId);
    if (dispatchedCandidateIds.size > 200) {
      const oldest = dispatchedCandidateIds.values().next().value;
      dispatchedCandidateIds.delete(oldest);
    }
  };
  const canServeCandidate = (cand, client) => {
    if (!cand || !cand.candidateId) return false;
    if (client.after && cand.candidateId === client.after) return false;
    if (dispatchedCandidateIds.has(cand.candidateId)) return false;
    if (client.pageUrl && !matchesUrlPattern(client.pageUrl, cand.matchPattern)) return false;
    return true;
  };
  const dispatchCandidateToBestWaiter = (cand) => {
    let bestWaiter = null;
    let bestScore = -1;
    for (const waiter of [...candidateWaiters]) {
      if (!canServeCandidate(cand, waiter)) continue;
      let score = 0;
      if (waiter.sessionId && waiter.sessionId === cand.sessionId) score += 4;
      if (waiter.visible) score += 2;
      if (waiter.pageUrl) score += 1;
      if (score > bestScore) {
        bestScore = score;
        bestWaiter = waiter;
      }
    }
    if (bestWaiter) {
      markCandidateDispatched(cand.candidateId);
      bestWaiter.dispatch(cand);
    }
  };
  // 串行化写入锁，避免同一会话高频连续追加 turns 时产生文件读写竞态
  let writeChain = Promise.resolve();
  const enqueueWrite = (fn) => {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  };

  const createEmptySessionState = (sessionId = '') => ({
    sessionId,
    agyConversationId: null,
    cliWindowUrl: null,
    taskMode: DEFAULT_TASK_MODE,
    taskModeLabel: TASK_MODE_MAP.get(DEFAULT_TASK_MODE)?.label || '',
    model: '',
    modelLabel: '',
    status: 'idle',
    phase: '就绪',
    activeTurn: 0,
    seq: 0,
    startedAt: null,
    updatedAt: null,
    finishedAt: null,
    streamingReply: '',
    lastSummary: '',
    turnReplies: {},
    lastResult: null,
    distScript: null,
    events: [],
  });

  const loadedState = await readJsonIfExists(stateFile);
  let sessionState = loadedState && typeof loadedState === 'object'
    ? { ...createEmptySessionState(), ...loadedState }
    : createEmptySessionState();
  if (sessionState.status === 'running') {
    sessionState.status = 'idle';
    sessionState.phase = '上次运行已中断，等待继续';
  }

  const snapshotState = () => JSON.parse(JSON.stringify(sessionState));

  const notifyStateWaiters = () => {
    const snap = snapshotState();
    for (const fn of [...stateWaiters]) fn(snap);
  };

  let logChain = Promise.resolve();
  const appendAgentLog = (line) => {
    const entry = `[${new Date().toISOString()}] ${line}\n`;
    logChain = logChain
      .then(async () => {
        try {
          const st = await fs.stat(agentLogFile).catch(() => null);
          if (st && st.size > 200 * 1024) {
            const old = await fs.readFile(agentLogFile, 'utf8');
            await fs.writeFile(agentLogFile, old.slice(-100 * 1024), 'utf8');
          }
          await fs.appendFile(agentLogFile, entry, 'utf8');
        } catch {
          // 忽略日志写入错误
        }
      })
      .catch(() => {});
  };

  const appendSessionEvent = async (type, text, patch = {}) => {
    const now = new Date().toISOString();
    const updated = await enqueueWrite(async () => {
      Object.assign(sessionState, patch);
      sessionState.seq = Number(sessionState.seq || 0) + 1;
      sessionState.updatedAt = now;
      if (text) {
        const events = Array.isArray(sessionState.events) ? [...sessionState.events] : [];
        events.push({
          seq: sessionState.seq,
          turn: Number(sessionState.activeTurn || 1),
          at: now,
          type,
          text: clip(text, 320),
        });
        sessionState.events = events.slice(-80);
      }
      await writeJsonAtomic(stateFile, sessionState);
      return snapshotState();
    });
    notifyStateWaiters();
    return updated;
  };

  const resetSessionStateFor = async (sessionId) => {
    const baseSeq = Number(sessionState.seq || 0);
    await enqueueWrite(async () => {
      sessionState = createEmptySessionState(sessionId);
      sessionState.seq = baseSeq;
      await writeJsonAtomic(stateFile, sessionState);
    });
  };

  /** @type {{ sessionId: string, controller: AbortController, done: Promise<void> } | null} */
  let activeRun = null;
  let lastRunDone = Promise.resolve();
  let isClosing = false;

  const startAgentRun = (spec, { model } = {}) => {
    if (!spec || !spec.sessionId) {
      throw Object.assign(new Error('缺少有效的 spec，无法启动 AI 执行'), { statusCode: 400 });
    }
    if (activeRun) {
      throw Object.assign(new Error('当前已有 AI 任务在运行中，请等待完成或先点击「中止本轮」'), { statusCode: 409 });
    }

    let preset = resolveOrchestratorModel(model, { allowEmpty: true });
    if (!preset && spec.model) {
      preset = ORCHESTRATOR_MODEL_MAP.get(String(spec.model).trim()) || null;
    }
    if (!preset && sessionState.sessionId === spec.sessionId && sessionState.model) {
      preset = ORCHESTRATOR_MODEL_MAP.get(String(sessionState.model).trim()) || null;
    }
    if (!preset && (!agyModel || ORCHESTRATOR_MODEL_MAP.has(agyModel))) {
      preset = ORCHESTRATOR_MODEL_MAP.get(defaultModelId) || null;
    }
    const selectedModel = preset?.id || '';
    const selectedModelLabel = preset?.label || (agyModel || '');
    const activeTurnObj = Array.isArray(spec.turns) && spec.turns.length > 0
      ? spec.turns[spec.turns.length - 1]
      : null;
    const modePreset = resolveTaskMode(activeTurnObj?.taskMode || spec.taskMode || sessionState.taskMode, { allowEmpty: true })
      || TASK_MODE_MAP.get(DEFAULT_TASK_MODE);
    const activeTaskMode = modePreset.id;
    const activeTaskModeLabel = modePreset.label;

    const controller = new AbortController();
    const runCtx = { sessionId: spec.sessionId, controller, done: Promise.resolve() };
    activeRun = runCtx;

    const turnNo = Array.isArray(spec.turns) ? spec.turns.length : 1;
    const resumeConvId = sessionState.sessionId === spec.sessionId ? sessionState.agyConversationId : null;
    const startedAt = new Date().toISOString();

    const runPromise = (async () => {
      const modelTag = selectedModelLabel ? ` · ${selectedModelLabel}` : '';
      const modeTag = activeTaskModeLabel ? ` · ${activeTaskModeLabel}` : '';
      await appendSessionEvent(
        'agent_start',
        resumeConvId
          ? `已唤醒 Antigravity（续聊第 ${turnNo} 轮${modeTag}${modelTag}）…`
          : `已唤醒 Antigravity（第 ${turnNo} 轮${modeTag}${modelTag}）…`,
        {
          sessionId: spec.sessionId,
          taskMode: activeTaskMode,
          taskModeLabel: activeTaskModeLabel,
          model: selectedModel,
          modelLabel: selectedModelLabel,
          status: 'running',
          phase: resumeConvId ? `续聊第 ${turnNo} 轮执行中…` : `第 ${turnNo} 轮执行中…`,
          activeTurn: turnNo,
          startedAt,
          finishedAt: null,
          streamingReply: '',
          lastSummary: '',
        }
      );

      let lastToolPhaseAt = 0;
      let lastDeltaAt = 0;
      const onEvent = (ev) => {
        if (!ev || controller.signal.aborted || isClosing) return;
        if (ev.type === 'init' && ev.conversationId) {
          enqueueWrite(async () => {
            if (isClosing) return;
            if (sessionState.sessionId === spec.sessionId) {
              sessionState.agyConversationId = ev.conversationId;
              await writeJsonAtomic(stateFile, sessionState);
            }
          }).catch(() => {});
          return;
        }
        if (ev.type === 'delta' && typeof ev.text === 'string') {
          const nowTs = Date.now();
          if (nowTs - lastDeltaAt < 350) return;
          lastDeltaAt = nowTs;
          sessionState.streamingReply = clip(ev.text, 4000);
          sessionState.seq = Number(sessionState.seq || 0) + 1;
          notifyStateWaiters();
          return;
        }
        if (ev.type === 'tool' && ev.text) {
          const nowTs = Date.now();
          const lineText = ev.detail ? `${ev.text} (${ev.detail})` : ev.text;
          if (nowTs - lastToolPhaseAt < 350 && ev.text === sessionState.phase) return;
          lastToolPhaseAt = nowTs;
          appendSessionEvent('progress', lineText, { phase: ev.text }).catch(() => {});
        }
      };

      let outcome;
      try {
        const runner = customAgentRunner || runAgyCliRunner;
        outcome = await runner({
          agyBin,
          agyModel,
          agySettings,
          agyTimeoutSec,
          selectedModel,
          selectedModelPreset: preset || null,
          spec,
          resumeConversationId: resumeConvId,
          port: actualPort,
          workspaceDir,
          distDir,
          onEvent,
          onLog: appendAgentLog,
          signal: controller.signal,
        });
      } catch (err) {
        outcome = {
          ok: false,
          cancelled: controller.signal.aborted,
          conversationId: resumeConvId,
          summary: '',
          error: err?.message || String(err),
        };
      }

      if (activeRun === runCtx) {
        activeRun = null;
      }
      if (isClosing) return;

      const latestResult = await readJsonIfExists(resultFile);
      const matchedResult = latestResult && latestResult.sessionId === spec.sessionId ? latestResult : null;
      const finishedAt = new Date().toISOString();

      let nextStatus = 'idle';
      let nextPhase = '执行结束';
      let eventType = 'agent_done';
      let eventText = '';

      if (outcome?.cancelled || controller.signal.aborted) {
        nextStatus = 'cancelled';
        nextPhase = '已由用户中止本轮执行';
        eventType = 'cancelled';
        eventText = nextPhase;
      } else if (!outcome?.ok) {
        nextStatus = 'error';
        const errMsg = clip(outcome?.error || 'AI 执行异常', 160);
        nextPhase = `执行失败: ${errMsg}`;
        eventType = 'error';
        eventText = nextPhase;
      } else if (matchedResult?.passed === true) {
        nextStatus = 'passed';
        nextPhase = matchedResult.mode === 'exec'
          ? `第 ${turnNo} 轮页面操作完成 ✓`
          : `第 ${turnNo} 轮验收通过 ✓`;
        eventType = 'agent_done';
        eventText = outcome.summary ? `AI 总结: ${outcome.summary}` : nextPhase;
      } else if (matchedResult?.passed === false) {
        nextStatus = 'failed';
        nextPhase = matchedResult.mode === 'exec'
          ? `第 ${turnNo} 轮页面操作未通过: ${clip(matchedResult.evidence || '', 60)}`
          : `第 ${turnNo} 轮验收未通过: ${clip(matchedResult.evidence || '', 60)}`;
        eventType = 'agent_done';
        eventText = nextPhase;
      } else {
        nextStatus = 'idle';
        nextPhase = outcome.summary ? `第 ${turnNo} 轮已完成` : '本轮执行完成';
        eventType = 'agent_done';
        eventText = outcome.summary ? `AI 回复: ${outcome.summary}` : nextPhase;
      }

      if (isClosing) return;
      const replyText = clip(outcome?.summary || outcome?.error || '', 4000);
      const nextTurnReplies = { ...(sessionState.turnReplies || {}) };
      if (replyText) {
        nextTurnReplies[String(turnNo)] = replyText;
      }
      await appendSessionEvent(eventType, eventText, {
        sessionId: spec.sessionId,
        agyConversationId: outcome?.conversationId || sessionState.agyConversationId || null,
        status: nextStatus,
        phase: nextPhase,
        finishedAt,
        streamingReply: '',
        lastSummary: replyText,
        turnReplies: nextTurnReplies,
        lastResult: matchedResult || sessionState.lastResult,
      });
    })().catch((err) => {
      if (activeRun === runCtx) activeRun = null;
      appendAgentLog(`[runner_fatal] ${err?.stack || err?.message || String(err)}`);
    });

    runCtx.done = runPromise;
    lastRunDone = runPromise;

    return {
      sessionId: spec.sessionId,
      turn: turnNo,
      resumed: Boolean(resumeConvId),
    };
  };

  const hasActiveConsoleClient = () =>
    [...stateWaiters].some((w) => w.fromConsole) || (Date.now() - lastConsolePollAt < 5000);

  const launchCliBrowserWindow = async (sessionId = '') => {
    const query = sessionId ? `?session=${encodeURIComponent(sessionId)}` : '';
    const cliWindowUrl = `http://${host}:${actualPort}/console${query}`;
    if (!openCliWindow) {
      return { cliWindowUrl, cliWindowOpened: false, cliWindowReused: false };
    }
    if (sessionState) {
      enqueueWrite(async () => {
        sessionState.cliWindowUrl = cliWindowUrl;
        await writeJsonAtomic(stateFile, sessionState);
      }).catch(() => {});
    }
    if (hasActiveConsoleClient()) {
      return { cliWindowUrl, cliWindowOpened: false, cliWindowReused: true };
    }
    try {
      const win = await openWindowFn(cliWindowUrl);
      return {
        cliWindowUrl,
        cliWindowOpened: Boolean(win?.opened),
        cliWindowReused: false,
        cliWindowError: win?.error || undefined,
      };
    } catch (err) {
      return {
        cliWindowUrl,
        cliWindowOpened: false,
        cliWindowReused: false,
        cliWindowError: err?.message || String(err),
      };
    }
  };

  /** 共用：读取最近 agent_run.log 末尾 */
  const readRecentAgentLog = async () => {
    try {
      const st = await fs.stat(agentLogFile).catch(() => null);
      if (!st || st.size === 0) return '';
      const raw = await fs.readFile(agentLogFile, 'utf8');
      return raw.slice(-8192);
    } catch {
      return '';
    }
  };

  /** 共用：处理 /api/session/state 与 /console/api/state 查询和长轮询 */
  const handleSessionStatePoll = async (req, res, reqUrl, { fromConsole = false } = {}) => {
    if (fromConsole) {
      lastConsolePollAt = Date.now();
    }
    const reqSessionId = reqUrl.searchParams.get('sessionId') || '';
    const afterSeqRaw = reqUrl.searchParams.get('afterSeq');
    const hasAfterSeq = afterSeqRaw !== null && afterSeqRaw !== '';
    const afterSeq = hasAfterSeq ? Number(afterSeqRaw) : -1;
    const waitMs = Math.min(20000, Math.max(0, Number(reqUrl.searchParams.get('waitMs') || 0)));

    const buildPayload = async (changed) => {
      const spec = await readJsonIfExists(specFile);
      const matchedSpec = spec && (!reqSessionId || spec.sessionId === reqSessionId) ? spec : null;
      const state = (!reqSessionId || sessionState.sessionId === reqSessionId)
        ? snapshotState()
        : createEmptySessionState(reqSessionId);
      const payload = {
        ok: true,
        changed,
        autoRunEnabled,
        defaultModel: defaultModelId,
        models: ORCHESTRATOR_MODELS,
        defaultTaskMode: DEFAULT_TASK_MODE,
        taskModes: TASK_MODES,
        spec: matchedSpec,
        state,
      };
      if (fromConsole) {
        payload.recentLog = await readRecentAgentLog();
      }
      return payload;
    };

    const stateMatches = !reqSessionId || sessionState.sessionId === reqSessionId;
    if (!hasAfterSeq || waitMs <= 0 || (stateMatches && Number(sessionState.seq || 0) > afterSeq)) {
      sendJson(res, 200, await buildPayload(true));
      return;
    }

    await new Promise((resolve) => {
      let settled = false;
      const finish = async (changed) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        stateWaiters.delete(onState);
        if (fromConsole) lastConsolePollAt = Date.now();
        if (!res.writableEnded) {
          sendJson(res, 200, await buildPayload(changed));
        }
        resolve();
      };
      const onState = (snap) => {
        if (!snap) {
          finish(false);
          return true;
        }
        const matches = !reqSessionId || snap.sessionId === reqSessionId;
        if (matches && Number(snap.seq || 0) > afterSeq) {
          finish(true);
          return true;
        }
        return false;
      };
      onState.fromConsole = fromConsole;
      const timer = setTimeout(() => finish(false), waitMs);
      stateWaiters.add(onState);
      req.on('close', () => finish(false));
    });
  };

  /** 共用：中止当前运行中的后台 AI 任务 */
  const cancelActiveRun = async () => {
    if (!activeRun) {
      return { ok: true, cancelled: false, state: snapshotState() };
    }
    const runCtx = activeRun;
    activeRun = null;
    runCtx.controller.abort();
    await Promise.race([runCtx.done, new Promise((r) => setTimeout(r, 1500))]);
    if (sessionState.status !== 'cancelled') {
      await appendSessionEvent('cancelled', '已由用户中止本轮执行', {
        sessionId: runCtx.sessionId,
        status: 'cancelled',
        phase: '已由用户中止本轮执行',
        finishedAt: new Date().toISOString(),
        streamingReply: '',
      });
    }
    return { ok: true, cancelled: true, state: snapshotState() };
  };

  /** 共用：保存采集规格并按需自动唤醒执行 */
  const submitSpecAndMaybeRun = async (body, { forceAutoRun = false, openWindow = true } = {}) => {
    const requestedPreset = resolveOrchestratorModel(body.model, { allowEmpty: true });
    const requestedTaskMode = resolveTaskMode(body.taskMode, { allowEmpty: true });
    const shouldAutoRun = forceAutoRun
      ? Boolean(autoRunEnabled)
      : Boolean(autoRunEnabled && body.autoRun !== false);
    if (shouldAutoRun && activeRun) {
      throw Object.assign(new Error('当前已有 AI 任务在运行中，请等待完成或先点击「中止本轮」'), { statusCode: 409 });
    }

    const savedSpec = await enqueueWrite(async () => {
      const existing = await readJsonIfExists(specFile);
      const url = clip(body.url || existing?.url || '', 1000).trim();
      if (!url) {
        throw Object.assign(new Error('缺少目标页面 url 字段'), { statusCode: 400 });
      }
      const runAt = body.runAt || existing?.runAt || 'document-idle';
      if (!VALID_RUN_AT.has(runAt)) {
        throw Object.assign(new Error(`非法 runAt="${runAt}"`), { statusCode: 400 });
      }
      const matchPattern = clip(body.matchPattern || existing?.matchPattern || deriveMatchPattern(url), 300);

      const requestedSessionId = body.sessionId ? clip(body.sessionId, 80).trim() : '';
      const isSameSession = Boolean(
        !body.reset &&
        existing &&
        requestedSessionId &&
        existing.sessionId === requestedSessionId
      );
      const sessionId = isSameSession
        ? existing.sessionId
        : (requestedSessionId || generateSessionId());

      const specTaskMode = requestedTaskMode?.id || (isSameSession ? existing?.taskMode : undefined) || DEFAULT_TASK_MODE;

      let turns;
      if (Array.isArray(body.turns) && body.turns.length > 0 && !isSameSession) {
        turns = body.turns.map((t, idx) => normalizeTurn(t, idx + 1));
      } else {
        const turnInput = Array.isArray(body.turns) && body.turns.length > 0
          ? body.turns[body.turns.length - 1]
          : (body.turn && typeof body.turn === 'object' ? body.turn : body);
        const prevTurns = isSameSession && Array.isArray(existing.turns) ? existing.turns : [];
        const nextTurn = normalizeTurn(
          { ...turnInput, taskMode: turnInput.taskMode || requestedTaskMode?.id },
          prevTurns.length + 1
        );
        turns = [...prevTurns, nextTurn];
      }

      const specModel = requestedPreset?.id || (isSameSession ? existing?.model : undefined) || undefined;
      const spec = compactObject({
        sessionId,
        url,
        matchPattern,
        runAt,
        taskMode: specTaskMode,
        model: specModel,
        turns,
      });
      await writeJsonAtomic(specFile, spec);
      return spec;
    });

    const isSessionSwitch = Boolean(body.reset || (sessionState.sessionId && sessionState.sessionId !== savedSpec.sessionId));
    if (isSessionSwitch || !sessionState.sessionId) {
      await resetSessionStateFor(savedSpec.sessionId);
    }

    const latestTurn = savedSpec.turns[savedSpec.turns.length - 1];
    const goalPreview = clip(latestTurn?.userGoal || latestTurn?.targetSelector || '', 90);
    const activeTaskModeId = latestTurn?.taskMode || savedSpec.taskMode || DEFAULT_TASK_MODE;
    const activeTaskModePreset = TASK_MODE_MAP.get(activeTaskModeId) || TASK_MODE_MAP.get(DEFAULT_TASK_MODE);
    const specModelPatch = savedSpec.model
      ? {
          model: savedSpec.model,
          modelLabel: ORCHESTRATOR_MODEL_MAP.get(savedSpec.model)?.label || '',
        }
      : {};
    const stateAfterSpec = await appendSessionEvent(
      'spec',
      `提交第 ${savedSpec.turns.length} 轮需求 (${activeTaskModePreset.label}): ${goalPreview}`,
      {
        sessionId: savedSpec.sessionId,
        activeTurn: savedSpec.turns.length,
        taskMode: activeTaskModePreset.id,
        taskModeLabel: activeTaskModePreset.label,
        distScript: null,
        phase: shouldAutoRun ? '已接收需求，正在唤醒 AI…' : '已接收需求（手动模式）',
        ...specModelPatch,
      }
    );

    for (const notify of [...specWaiters]) {
      notify(savedSpec);
    }

    let agentTriggered = false;
    let cliWindowInfo = { cliWindowUrl: null, cliWindowOpened: false, cliWindowReused: false };
    if (shouldAutoRun) {
      startAgentRun(savedSpec, { model: savedSpec.model });
      agentTriggered = true;
      if (openWindow) {
        cliWindowInfo = await launchCliBrowserWindow(savedSpec.sessionId);
      }
    }

    return compactObject({
      ok: true,
      sessionId: savedSpec.sessionId,
      turnCount: savedSpec.turns.length,
      spec: savedSpec,
      autoRunEnabled,
      agentTriggered,
      cliWindowUrl: cliWindowInfo.cliWindowUrl,
      cliWindowOpened: cliWindowInfo.cliWindowOpened,
      cliWindowReused: cliWindowInfo.cliWindowReused,
      cliWindowError: cliWindowInfo.cliWindowError,
      state: stateAfterSpec,
    });
  };

  /** 执行正式脚本打包（供 POST /api/build-dist 与 CLI 共用） */
  const performBuildDist = async ({ slug: rawSlug, name, description, force = false } = {}) => {
    const [spec, candidate, latestResult] = await Promise.all([
      readJsonIfExists(specFile),
      readJsonIfExists(candidateFile),
      readJsonIfExists(resultFile),
    ]);
    if (!candidate) {
      throw Object.assign(new Error(`未找到候选脚本文件: ${candidateFile}`), { statusCode: 400 });
    }
    if (!force) {
      if (!latestResult || latestResult.sessionId !== candidate.sessionId || !latestResult.passed) {
        throw Object.assign(
          new Error('最新执行结果尚未通过验收 (passed !== true)，拒绝转正输出；如需强制打包请加 force=true'),
          { statusCode: 400 }
        );
      }
    }

    const slug = String(rawSlug || deriveSlugFromSpec(spec, candidate.sessionId)).replace(/\.user\.js$/, '');
    const fileName = `${slug}.user.js`;
    if (!SAFE_SCRIPT_NAME_RE.test(fileName)) {
      throw Object.assign(new Error(`非法 slug="${slug}"`), { statusCode: 400 });
    }

    const latestTurn = Array.isArray(spec?.turns) && spec.turns.length > 0
      ? spec.turns[spec.turns.length - 1]
      : null;
    const resolvedName = name || (latestTurn?.userGoal ? clip(latestTurn.userGoal.replace(/[\r\n]+/g, ' '), 28) : undefined);

    const content = buildUserscriptContent({
      slug,
      name: resolvedName,
      description,
      spec,
      candidate,
    });
    await fs.mkdir(distDir, { recursive: true });
    const outPath = path.join(distDir, fileName);
    await fs.writeFile(outPath, content, 'utf8');

    const installUrl = `http://${host}:${actualPort}/install/${fileName}`;
    const distInfo = {
      slug,
      fileName,
      name: resolvedName || `Antigravity Custom Script (${slug})`,
      installUrl,
      builtAt: new Date().toISOString(),
    };
    if (!sessionState.sessionId || sessionState.sessionId === candidate.sessionId) {
      await appendSessionEvent('dist', `已打包正式脚本: ${fileName}`, {
        sessionId: candidate.sessionId,
        distScript: distInfo,
      });
    }
    return {
      ok: true,
      ...distInfo,
      distFile: outPath,
    };
  };

  /** 共用：校验并持久化 /console/api/run 与 /api/agent/run 传入的模型与任务模式选择 */
  const runAgentWithOptionalModel = async (body = {}) => {
    const requestedPreset = resolveOrchestratorModel(body.model, { allowEmpty: true });
    const requestedTaskMode = resolveTaskMode(body.taskMode, { allowEmpty: true });
    const spec = (requestedPreset || requestedTaskMode)
      ? await enqueueWrite(async () => {
          const cur = await readJsonIfExists(specFile);
          if (!cur || (body.sessionId && cur.sessionId !== body.sessionId)) {
            throw Object.assign(new Error('未找到匹配的采集规格，请先提交本轮需求'), { statusCode: 404 });
          }
          let changed = false;
          if (requestedPreset && cur.model !== requestedPreset.id) {
            cur.model = requestedPreset.id;
            changed = true;
          }
          if (requestedTaskMode && cur.taskMode !== requestedTaskMode.id) {
            cur.taskMode = requestedTaskMode.id;
            if (Array.isArray(cur.turns) && cur.turns.length > 0) {
              cur.turns[cur.turns.length - 1].taskMode = requestedTaskMode.id;
            }
            changed = true;
          }
          if (changed) {
            await writeJsonAtomic(specFile, cur);
          }
          return cur;
        })
      : await readJsonIfExists(specFile);
    if (!spec || (body.sessionId && spec.sessionId !== body.sessionId)) {
      throw Object.assign(new Error('未找到匹配的采集规格，请先提交本轮需求'), { statusCode: 404 });
    }
    return startAgentRun(spec, { model: requestedPreset?.id });
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url || '/', `http://${host}:${port}`);
      const pathname = reqUrl.pathname;

      // 显式拦截所有 OPTIONS 预检请求且不返回任何 CORS 头，彻底封死普通网页跨域访问
      if (req.method === 'OPTIONS') {
        sendJson(res, 403, { error: '禁止跨域预检请求 (CORS disabled)' });
        return;
      }

      if (req.method === 'GET' && pathname === '/favicon.ico') {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }

      // 友好只读状态页：不泄露 Token 与业务数据、不返回 CORS 头，避免浏览器直访误判为服务异常
      if (req.method === 'GET' && (pathname === '/' || pathname === '/status')) {
        const listenAddr = server.address();
        const listenPort = typeof listenAddr === 'object' && listenAddr ? listenAddr.port : port;
        let distScripts = [];
        let distArtifacts = [];
        try {
          const entries = await fs.readdir(distDir);
          distScripts = entries.filter((f) => SAFE_SCRIPT_NAME_RE.test(f)).sort();
          distArtifacts = entries
            .filter((f) => !SAFE_SCRIPT_NAME_RE.test(f) && SAFE_ARTIFACT_NAME_RE.test(f))
            .sort();
        } catch {
          distScripts = [];
          distArtifacts = [];
        }
        const distItemsHtml = distScripts.length > 0
          ? distScripts
              .map((fileName) => {
                const encoded = encodeURIComponent(fileName);
                return `<li><a href="/install/${encoded}">${escapeHtml(fileName)}</a></li>`;
              })
              .join('')
          : '<li class="muted">暂无已打包油猴脚本（油猴模式验收通过并执行 build-dist 后会显示在这里）</li>';
        const artifactItemsHtml = distArtifacts.length > 0
          ? distArtifacts
              .map((fileName) => {
                const encoded = encodeURIComponent(fileName);
                return `<li><a href="/files/${encoded}" target="_blank" rel="noopener noreferrer">${escapeHtml(fileName)}</a></li>`;
              })
              .join('')
          : '<li class="muted">暂无 Playwright / 通用网页脚本（在网页或 /console 下达脚本需求后将生成到 dist/）</li>';

        const defaultModelLabel = ORCHESTRATOR_MODEL_MAP.get(defaultModelId)?.label || agyModel || defaultModelId;
        const activeModelDisplay = sessionState.modelLabel || defaultModelLabel;
        const activeModeDisplay = sessionState.taskModeLabel || TASK_MODE_MAP.get(DEFAULT_TASK_MODE)?.label || DEFAULT_TASK_MODE;

        const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>Antigravity 通用浏览器桥接运行中</title>
<style>
  body { font: 14px/1.6 system-ui, -apple-system, "Segoe UI", sans-serif; background: #0f172a; color: #e2e8f0; max-width: 680px; margin: 40px auto; padding: 0 20px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 20px 24px; }
  .ok { color: #4ade80; font-weight: 700; }
  h1 { font-size: 18px; margin: 0 0 12px; }
  h2 { font-size: 14px; color: #94a3b8; margin: 18px 0 8px; }
  a { color: #60a5fa; text-decoration: none; }
  a:hover { text-decoration: underline; }
  ul { margin: 6px 0 0; padding-left: 20px; }
  li { margin: 4px 0; }
  code { background: #0f172a; padding: 2px 6px; border-radius: 4px; font-family: ui-monospace, Consolas, monospace; font-size: 12px; }
  .muted { color: #94a3b8; }
</style>
</head>
<body>
  <div class="card">
    <h1><span class="ok">●</span> Antigravity 通用浏览器桥接运行中</h1>
    <p>监听地址：<code>http://${escapeHtml(host)}:${escapeHtml(listenPort)}</code>　PID：<code>${escapeHtml(process.pid)}</code></p>
    <p>L3 自动唤醒：<code>${autoRunEnabled ? '已启用 (agy CLI)' : '手动模式 (--no-auto-run)'}</code>${sessionState.sessionId ? `　当前会话：<code>${escapeHtml(sessionState.sessionId)}</code> (${escapeHtml(sessionState.status)})` : ''}　模式：<code>${escapeHtml(activeModeDisplay)}</code>　模型：<code>${escapeHtml(activeModelDisplay)}</code></p>
    ${autoRunEnabled ? `<p>CLI 对话窗口：<a href="/console" target="_blank" rel="noopener noreferrer">打开 Antigravity 实时对话与指令窗口 (/console)</a>（无需预先采集也可直接下达浏览器操作或脚本编写指令）</p>` : ''}
    <h2>1. 浏览器常驻桥接脚本（自动注入本地 Token）</h2>
    <ul><li><a href="/install/harness.user.js">安装 / 更新 harness.user.js</a></li></ul>
    <h2>2. 已打包油猴脚本（dist/*.user.js）</h2>
    <ul>${distItemsHtml}</ul>
    <h2>3. 已生成网页自动化脚本（dist/ Playwright · CDP · 其他）</h2>
    <ul>${artifactItemsHtml}</ul>
    <p class="muted" style="margin-top:16px">说明：<code>/api/*</code> 接口受 <code>X-Bridge-Token</code> 鉴权保护且禁用 CORS；在任意目标网页按 <code>Alt+Shift+S</code> 可拾取元素并切换模式，或直接打开 <code>/console</code> 下达指令。</p>
  </div>
</body>
</html>`;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
        });
        res.end(html);
        return;
      }

      // 唯一无需自定义 Header 的只读路由：供浏览器直接访问唤起 Tampermonkey 原生脚本安装界面
      if (req.method === 'GET' && pathname.startsWith('/install/')) {
        const fileName = decodeURIComponent(pathname.slice('/install/'.length));
        if (!SAFE_SCRIPT_NAME_RE.test(fileName)) {
          sendJson(res, 400, { error: '非法脚本文件名，必须匹配 *.user.js' });
          return;
        }

        let content;
        if (fileName === 'harness.user.js') {
          const rawHarness = await fs.readFile(harnessPath, 'utf8');
          // 通过本地安装链接下载时自动注入当前配对 Token，免去手工复制粘贴
          content = rawHarness.replace(
            "const PRECONFIGURED_TOKEN = '';",
            `const PRECONFIGURED_TOKEN = ${JSON.stringify(token)};`
          );
        } else {
          const targetPath = path.resolve(distDir, fileName);
          const resolvedDist = path.resolve(distDir);
          if (!targetPath.startsWith(`${resolvedDist}${path.sep}`)) {
            sendJson(res, 403, { error: '禁止路径越界访问' });
            return;
          }
          try {
            content = await fs.readFile(targetPath, 'utf8');
          } catch (err) {
            if (err && err.code === 'ENOENT') {
              sendJson(res, 404, { error: `未找到待安装脚本: dist/${fileName}` });
              return;
            }
            throw err;
          }
        }

        res.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
        return;
      }

      // 只读查看 dist/ 下生成的通用网页脚本（Playwright / CDP / Puppeteer / JS / TS 等，不含油猴脚本）
      if (req.method === 'GET' && pathname.startsWith('/files/')) {
        const fileName = decodeURIComponent(pathname.slice('/files/'.length));
        if (fileName.includes('/') || fileName.includes('\\') || SAFE_SCRIPT_NAME_RE.test(fileName) || !SAFE_ARTIFACT_NAME_RE.test(fileName)) {
          sendJson(res, 400, { error: '非法脚本文件名，仅允许 dist/ 下的单段通用脚本文件名' });
          return;
        }
        const targetPath = path.resolve(distDir, fileName);
        const resolvedDist = path.resolve(distDir);
        if (!targetPath.startsWith(`${resolvedDist}${path.sep}`)) {
          sendJson(res, 403, { error: '禁止路径越界访问' });
          return;
        }
        let content;
        try {
          content = await fs.readFile(targetPath, 'utf8');
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            sendJson(res, 404, { error: `未找到脚本文件: dist/${fileName}` });
            return;
          }
          throw err;
        }
        res.writeHead(200, {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(content);
        return;
      }

      // 独立浏览器实时对话窗口（无外部依赖，独立内存 X-Console-Token 鉴权）
      if (req.method === 'GET' && pathname === '/console') {
        const html = renderConsolePageHtml({
          consoleToken,
          models: ORCHESTRATOR_MODELS,
          defaultModel: defaultModelId,
          taskModes: TASK_MODES,
          defaultTaskMode: DEFAULT_TASK_MODE,
        });
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
        });
        res.end(html);
        return;
      }

      if (pathname.startsWith('/console/api/')) {
        const providedConsoleToken = req.headers['x-console-token'];
        if (!verifyToken(Array.isArray(providedConsoleToken) ? providedConsoleToken[0] : providedConsoleToken, consoleToken)) {
          sendJson(res, 403, { error: 'X-Console-Token 鉴权失败或缺失' });
          return;
        }
        if (req.method === 'GET' && pathname === '/console/api/state') {
          await handleSessionStatePoll(req, res, reqUrl, { fromConsole: true });
          return;
        }
        if (req.method === 'POST' && pathname === '/console/api/followup') {
          const body = await readJsonBody(req);
          const userGoal = clip(body.userGoal ?? '', 8000).trim();
          if (!userGoal) {
            sendJson(res, 400, { error: '指令或追问内容不能为空' });
            return;
          }
          resolveOrchestratorModel(body.model, { allowEmpty: true });
          const reqMode = resolveTaskMode(body.taskMode, { allowEmpty: true });
          const existing = await readJsonIfExists(specFile);
          if (!existing || !existing.url) {
            // 通用直发模式：无需网页前置采集，从指令中提取目标 URL（无则回退 about:blank）直接启动新会话
            const urlMatch = userGoal.match(/https?:\/\/[^\s<>"'`]+/i);
            const inferredUrl = urlMatch ? urlMatch[0] : 'about:blank';
            const payload = await submitSpecAndMaybeRun({
              sessionId: body.sessionId || undefined,
              url: inferredUrl,
              matchPattern: inferredUrl === 'about:blank' ? '*://*/*' : deriveMatchPattern(inferredUrl),
              runAt: 'document-idle',
              taskMode: reqMode?.id || DEFAULT_TASK_MODE,
              model: body.model,
              source: 'console-direct',
              userGoal,
            }, { forceAutoRun: true, openWindow: false });
            sendJson(res, 200, payload);
            return;
          }
          const payload = await submitSpecAndMaybeRun({
            sessionId: body.sessionId || existing.sessionId,
            url: existing.url,
            matchPattern: existing.matchPattern,
            runAt: existing.runAt,
            taskMode: reqMode?.id || existing.taskMode || DEFAULT_TASK_MODE,
            model: body.model,
            source: 'harness-picker',
            userGoal,
          }, { forceAutoRun: true, openWindow: false });
          sendJson(res, 200, payload);
          return;
        }
        if (req.method === 'POST' && pathname === '/console/api/cancel') {
          sendJson(res, 200, await cancelActiveRun());
          return;
        }
        if (req.method === 'POST' && pathname === '/console/api/run') {
          const body = await readJsonBody(req).catch(() => ({}));
          const info = await runAgentWithOptionalModel(body);
          sendJson(res, 200, { ok: true, ...info, state: snapshotState() });
          return;
        }
        if (req.method === 'POST' && pathname === '/console/api/build-dist') {
          const body = await readJsonBody(req).catch(() => ({}));
          const built = await performBuildDist({
            slug: body.slug ? String(body.slug) : undefined,
            name: body.name ? String(body.name) : undefined,
            description: body.description ? String(body.description) : undefined,
            force: Boolean(body.force),
          });
          sendJson(res, 200, built);
          return;
        }
        sendJson(res, 404, { error: `未知 Console 接口: ${pathname}` });
        return;
      }

      // 其余所有 /api/* 路由强制校验 X-Bridge-Token
      const providedToken = req.headers['x-bridge-token'];
      if (!verifyToken(Array.isArray(providedToken) ? providedToken[0] : providedToken, token)) {
        sendJson(res, 403, { error: 'X-Bridge-Token 鉴权失败或缺失' });
        return;
      }

      // 1. 健康检查
      if (req.method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          pid: process.pid,
          maxRounds: MAX_ROUNDS,
          autoRunEnabled,
          defaultModel: defaultModelId,
          defaultTaskMode: DEFAULT_TASK_MODE,
          taskModes: TASK_MODES,
          runningSessionId: activeRun?.sessionId || null,
        });
        return;
      }

      // 2. 读取最新采集规格
      if (req.method === 'GET' && pathname === '/api/spec') {
        const spec = await readJsonIfExists(specFile);
        if (!spec) {
          sendJson(res, 404, { error: '尚未采集任何规格 (latest_spec.json 不存在)' });
          return;
        }
        sendJson(res, 200, spec);
        return;
      }

      // 2b. 阻塞等待新采集规格（供外部脚本或 CLI wait-spec 使用）
      if (req.method === 'GET' && pathname === '/api/spec/wait') {
        const targetSessionId = reqUrl.searchParams.get('sessionId') || '';
        const afterTurn = reqUrl.searchParams.has('afterTurn')
          ? Number(reqUrl.searchParams.get('afterTurn'))
          : 0;
        const waitMs = Math.min(60000, Math.max(0, Number(reqUrl.searchParams.get('waitMs') || 20000)));

        const isNewSpecReady = (spec) => {
          if (!spec || !spec.sessionId) return false;
          const turnLen = Array.isArray(spec.turns) ? spec.turns.length : 0;
          if (targetSessionId && spec.sessionId !== targetSessionId) return true;
          return turnLen > afterTurn;
        };

        const currentSpec = await readJsonIfExists(specFile);
        if (isNewSpecReady(currentSpec)) {
          sendJson(res, 200, currentSpec);
          return;
        }
        if (waitMs <= 0) {
          sendJson(res, 408, { error: '暂无满足条件的新规格' });
          return;
        }

        await new Promise((resolve) => {
          let settled = false;
          const finish = (matched) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            specWaiters.delete(onSpec);
            if (matched && !res.writableEnded) {
              sendJson(res, 200, matched);
            } else if (!res.writableEnded) {
              sendJson(res, 408, { error: `等待新采集规格超时 (${waitMs}ms)` });
            }
            resolve();
          };
          const onSpec = (incoming) => {
            if (!incoming) {
              finish(null);
              return true;
            }
            if (isNewSpecReady(incoming)) {
              finish(incoming);
              return true;
            }
            return false;
          };
          const timer = setTimeout(() => finish(null), waitMs);
          specWaiters.add(onSpec);
          req.on('close', () => finish(null));
        });
        return;
      }

      // 3. 提交或追加多轮采集规格（sessionId + turns[] 增量流，L3 支持自动唤醒）
      if (req.method === 'POST' && pathname === '/api/spec') {
        const body = await readJsonBody(req);
        const result = await submitSpecAndMaybeRun(body);
        sendJson(res, 200, result);
        return;
      }

      // 3b. 查询或长轮询会话进度与事件流（L3 浮窗核心同步接口）
      if (req.method === 'GET' && pathname === '/api/session/state') {
        await handleSessionStatePoll(req, res, reqUrl, { fromConsole: false });
        return;
      }

      // 3c. 手动重跑当前会话 AI 执行
      if (req.method === 'POST' && pathname === '/api/agent/run') {
        const body = await readJsonBody(req).catch(() => ({}));
        const info = await runAgentWithOptionalModel(body);
        const cliWindowInfo = await launchCliBrowserWindow(info.sessionId);
        sendJson(res, 200, compactObject({
          ok: true,
          ...info,
          cliWindowUrl: cliWindowInfo.cliWindowUrl,
          cliWindowOpened: cliWindowInfo.cliWindowOpened,
          cliWindowReused: cliWindowInfo.cliWindowReused,
          cliWindowError: cliWindowInfo.cliWindowError,
          state: snapshotState(),
        }));
        return;
      }

      // 3d. 中止当前正在运行的后台 AI 任务
      if (req.method === 'POST' && pathname === '/api/agent/cancel') {
        sendJson(res, 200, await cancelActiveRun());
        return;
      }

      // 3e. 通过 HTTP 触发正式脚本打包并更新浮窗一键安装链接
      if (req.method === 'POST' && pathname === '/api/build-dist') {
        const body = await readJsonBody(req);
        const built = await performBuildDist({
          slug: body.slug ? String(body.slug) : undefined,
          name: body.name ? String(body.name) : undefined,
          description: body.description ? String(body.description) : undefined,
          force: Boolean(body.force),
        });
        sendJson(res, 200, built);
        return;
      }

      // 4. 下发候选执行包（mode = "run" | "probe"）
      if (req.method === 'POST' && pathname === '/api/candidate') {
        const body = await readJsonBody(req);
        const savedCandidate = await enqueueWrite(async () => {
          const existingSpec = await readJsonIfExists(specFile);
          const sessionId = clip(body.sessionId || existingSpec?.sessionId || '', 80).trim();
          if (!sessionId) {
            throw Object.assign(new Error('缺少 sessionId，且当前无活跃 latest_spec.json'), { statusCode: 400 });
          }

          const mode = body.mode || 'run';
          if (!VALID_MODES.has(mode)) {
            throw Object.assign(new Error(`非法 mode="${mode}"，仅允许 run、probe 或 exec`), { statusCode: 400 });
          }

          const round = Number(body.round ?? 1);
          if (!Number.isInteger(round) || round < 1) {
            throw Object.assign(new Error('round 必须为大于等于 1 的整数'), { statusCode: 400 });
          }
          // 护栏 2：单任务最多自动迭代 3 轮，超限立即熔断拦截交人工介入
          if (round > MAX_ROUNDS && !body.manualOverride) {
            throw Object.assign(
              new Error(`自动迭代轮次 round=${round} 超过上限 (maxRounds=${MAX_ROUNDS})，请停止自动重试并输出差异报告交人工介入`),
              { statusCode: 400 }
            );
          }

          const runAt = body.runAt || existingSpec?.runAt || 'document-idle';
          if (!VALID_RUN_AT.has(runAt)) {
            throw Object.assign(new Error(`非法 runAt="${runAt}"`), { statusCode: 400 });
          }

          const cleanupMode = body.cleanupMode || (runAt === 'document-start' ? 'reload' : 'hook');
          if (!VALID_CLEANUP.has(cleanupMode)) {
            throw Object.assign(new Error(`非法 cleanupMode="${cleanupMode}"`), { statusCode: 400 });
          }

          const scriptCode = typeof body.scriptCode === 'string' ? body.scriptCode : '';
          if (!scriptCode.trim()) {
            throw Object.assign(new Error('scriptCode 不能为空'), { statusCode: 400 });
          }

          const verifyCode = typeof body.verifyCode === 'string' ? body.verifyCode : '';
          if (mode === 'run' && !verifyCode.trim()) {
            throw Object.assign(new Error('mode="run" 时 verifyCode 断言代码必填'), { statusCode: 400 });
          }

          const grants = Array.isArray(body.grants)
            ? body.grants.map((g) => String(g).trim()).filter(Boolean)
            : ['GM_addStyle', 'GM_setClipboard'];
          const matchPattern = clip(
            body.matchPattern || existingSpec?.matchPattern || (existingSpec?.url ? deriveMatchPattern(existingSpec.url) : '*://*/*'),
            300
          );
          const timeoutMs = Math.min(30000, Math.max(100, Number(body.timeoutMs ?? 3000)));
          const candidateId = body.candidateId
            ? clip(body.candidateId, 120)
            : `${sessionId}:r${round}:${mode}:${Date.now()}`;

          const candidate = {
            candidateId,
            sessionId,
            matchPattern,
            round,
            mode,
            runAt,
            cleanupMode,
            grants,
            timeoutMs,
            scriptCode,
            verifyCode,
            createdAt: new Date().toISOString(),
          };

          await writeJsonAtomic(candidateFile, candidate);
          dispatchedCandidateIds.delete(candidate.candidateId);
          return candidate;
        });

        if (sessionState.sessionId === savedCandidate.sessionId) {
          const modeLabel = savedCandidate.mode === 'probe'
            ? '定向探针'
            : (savedCandidate.mode === 'exec' ? '页面直接操作' : '候选油猴脚本');
          await appendSessionEvent(
            'candidate',
            `下发第 ${savedCandidate.round} 轮${modeLabel}至当前网页…`
          );
        }

        dispatchCandidateToBestWaiter(savedCandidate);

        sendJson(res, 200, { ok: true, candidate: savedCandidate });
        return;
      }

      // 5. 油猴沙箱拉取待执行候选包（支持 after 去重、url 定向匹配、sessionId/visible 择优与 waitMs 长轮询）
      if (req.method === 'GET' && pathname === '/api/candidate') {
        const after = reqUrl.searchParams.get('after') || '';
        const pageUrl = reqUrl.searchParams.get('url') || '';
        const clientSessionId = reqUrl.searchParams.get('sessionId') || '';
        const visibleParam = reqUrl.searchParams.get('visible');
        const visible = visibleParam === '1' || visibleParam === 'true';
        const waitMs = Math.min(25000, Math.max(0, Number(reqUrl.searchParams.get('waitMs') || 0)));

        const current = await readJsonIfExists(candidateFile);
        if (canServeCandidate(current, { after, pageUrl })) {
          markCandidateDispatched(current.candidateId);
          sendJson(res, 200, current);
          return;
        }

        if (waitMs <= 0) {
          res.writeHead(204, { 'Cache-Control': 'no-store' });
          res.end();
          return;
        }

        await new Promise((resolve) => {
          let settled = false;
          const finish = (cand) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            candidateWaiters.delete(waiter);
            if (cand && !res.writableEnded) {
              sendJson(res, 200, cand);
            } else if (!res.writableEnded) {
              res.writeHead(204, { 'Cache-Control': 'no-store' });
              res.end();
            }
            resolve();
          };
          const waiter = {
            after,
            pageUrl,
            sessionId: clientSessionId,
            visible,
            dispatch: (cand) => finish(cand || null),
          };
          const timer = setTimeout(() => finish(null), waitMs);
          candidateWaiters.add(waiter);
          req.on('close', () => finish(null));
        });
        return;
      }

      // 6. 油猴沙箱回传执行/探针结果
      if (req.method === 'POST' && pathname === '/api/result') {
        const body = await readJsonBody(req);
        const savedResult = await enqueueWrite(async () => {
          const sessionId = clip(body.sessionId ?? '', 80).trim();
          if (!sessionId) {
            throw Object.assign(new Error('result 缺少 sessionId'), { statusCode: 400 });
          }
          const round = Number(body.round ?? 1);
          const mode = VALID_MODES.has(body.mode) ? body.mode : 'run';

          let normalizedProbe = null;
          if (body.probeOutput !== null && body.probeOutput !== undefined) {
            const rawProbe = typeof body.probeOutput === 'string'
              ? body.probeOutput
              : JSON.stringify(body.probeOutput);
            // 严格遵守计划契约：定向探针输出限长 ≤ 1500 字符，控制单轮 ~200 tokens
            normalizedProbe = clip(rawProbe, 1500);
          }

          const sanitizeList = (arr) =>
            Array.isArray(arr) ? arr.slice(0, 10).map((item) => clip(item, 500)) : [];

          const result = compactObject({
            candidateId: body.candidateId ? clip(body.candidateId, 120) : undefined,
            sessionId,
            round,
            mode,
            passed: Boolean(body.passed),
            evidence: clip(body.evidence ?? '', 1000),
            probeOutput: normalizedProbe,
            matchedTargetCount: Number(body.matchedTargetCount ?? 0),
            runtimeExceptions: sanitizeList(body.runtimeExceptions),
            consoleErrors: sanitizeList(body.consoleErrors),
            urlAfter: clip(body.urlAfter ?? '', 500),
            timestamp: new Date().toISOString(),
          });

          await writeJsonAtomic(resultFile, result);
          return result;
        });

        for (const notify of [...resultWaiters]) {
          notify(savedResult);
        }

        if (sessionState.sessionId === savedResult.sessionId) {
          const resultSummary = savedResult.mode === 'probe'
            ? `第 ${savedResult.round} 轮探针已回传 (${(savedResult.probeOutput || '').length} 字符)`
            : (savedResult.mode === 'exec'
                ? `第 ${savedResult.round} 轮页面直接操作${savedResult.passed ? '完成 ✓' : '失败 ✗'}: ${clip(savedResult.evidence || '', 70)}`
                : `第 ${savedResult.round} 轮${savedResult.passed ? '验收通过 ✓' : '验收未通过 ✗'}: ${clip(savedResult.evidence || '', 70)}`);
          await appendSessionEvent('result', resultSummary, { lastResult: savedResult });
        }

        sendJson(res, 200, { ok: true, result: savedResult });
        return;
      }

      // 7. 读取或阻塞长轮询等待执行结果（供 CLI wait-result 使用）
      if (req.method === 'GET' && pathname === '/api/result') {
        const filter = {
          candidateId: reqUrl.searchParams.get('candidateId') || undefined,
          sessionId: reqUrl.searchParams.get('sessionId') || undefined,
          round: reqUrl.searchParams.has('round') ? Number(reqUrl.searchParams.get('round')) : undefined,
          mode: reqUrl.searchParams.get('mode') || undefined,
          afterTimestamp: reqUrl.searchParams.get('afterTimestamp') || undefined,
        };
        const waitMs = Math.min(60000, Math.max(0, Number(reqUrl.searchParams.get('waitMs') || 0)));

        const current = await readJsonIfExists(resultFile);
        if (matchesResultFilter(current, filter)) {
          sendJson(res, 200, current);
          return;
        }

        if (waitMs <= 0) {
          sendJson(res, 404, { error: '尚未收到匹配的 latest_result.json', filter });
          return;
        }

        await new Promise((resolve) => {
          let settled = false;
          const finish = (matched) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resultWaiters.delete(onResult);
            if (matched && !res.writableEnded) {
              sendJson(res, 200, matched);
            } else if (!res.writableEnded) {
              sendJson(res, 408, { error: `等待油猴沙箱回传结果超时 (${waitMs}ms)`, filter });
            }
            resolve();
          };
          const onResult = (incoming) => {
            if (!incoming) {
              finish(null);
              return true;
            }
            if (matchesResultFilter(incoming, filter)) {
              finish(incoming);
              return true;
            }
            return false;
          };
          const timer = setTimeout(() => finish(null), waitMs);
          resultWaiters.add(onResult);
          req.on('close', () => finish(null));
        });
        return;
      }

      sendJson(res, 404, { error: `未知路由: ${req.method} ${pathname}` });
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      sendJson(res, status, { error: err?.message || '服务器内部错误' });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const address = server.address();
  actualPort = typeof address === 'object' && address ? address.port : port;
  const baseUrl = `http://${host}:${actualPort}`;

  return {
    server,
    host,
    port: actualPort,
    baseUrl,
    token,
    workspaceDir,
    distDir,
    close: async () => {
      isClosing = true;
      if (activeRun) {
        activeRun.controller.abort();
        activeRun = null;
      }
      for (const waiter of [...candidateWaiters]) waiter.dispatch(null);
      for (const notify of [...resultWaiters]) notify(null);
      for (const notify of [...stateWaiters]) notify(null);
      for (const notify of [...specWaiters]) notify(null);
      await new Promise((resolve) => server.close(() => resolve()));
      await Promise.allSettled([lastRunDone, writeChain, logChain]);
    },
  };
}

/** 轻量本地 HTTP 请求客户端（用于 CLI 与 self-test） */
export function requestBridge({ host = DEFAULT_HOST, port = DEFAULT_PORT, method = 'GET', path: reqPath, token, body }) {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null;
    const headers = {};
    if (token !== undefined && token !== null) {
      headers['X-Bridge-Token'] = token;
    }
    if (payload !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }

    const req = http.request({ host, port, method, path: reqPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const rawText = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try {
          json = rawText ? JSON.parse(rawText) : null;
        } catch {
          json = null;
        }
        resolve({
          statusCode: res.statusCode || 0,
          headers: res.headers,
          text: rawText,
          json,
        });
      });
    });
    req.on('error', reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

/** 解析简单命令行参数 --key value 或 --flag */
function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

/** 内置完整断言自检（步骤 1 验证项） */
export async function runSelfTest() {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ag-bridge-selftest-'));
  const workspaceDir = path.join(tmpRoot, 'workspace');
  const distDir = path.join(tmpRoot, 'dist');
  const dummyHarness = path.join(tmpRoot, 'harness.user.js');
  await fs.writeFile(dummyHarness, "// ==UserScript==\nconst PRECONFIGURED_TOKEN = '';\n", 'utf8');

  const instance = await createBridgeServer({
    workspaceDir,
    distDir,
    harnessPath: dummyHarness,
    port: 0,
  });

  try {
    const { port, token } = instance;

    // 校验桌面版 Orchestrator 模型白名单与 agy --settings 参数构造
    assert.equal(ORCHESTRATOR_MODELS.length, 10, '桌面版 Orchestrator 应包含 Neon(4)/Carbon(3)/Opus(3) 共 10 档');
    assert.equal(ORCHESTRATOR_MODELS.filter((m) => m.group === 'Gemini 4 Neon').length, 4);
    assert.equal(ORCHESTRATOR_MODELS.filter((m) => m.group === 'Gemini 4 Carbon').length, 3);
    assert.equal(ORCHESTRATOR_MODELS.filter((m) => m.group === 'Claude Opus 5.5').length, 3);
    assert.equal(ORCHESTRATOR_MODELS.some((m) => /argon|hydrogen|sonnet/i.test(m.id + m.label)), false, '不得包含单模型或企业版 Argon');

    for (const [id, expectedPlanner] of [
      ['orchestrator:claude-opus-5-5-high', 'Claude Opus 5.5 (High)'],
      ['orchestrator:gemini-4-neon-xhigh', 'Gemini 4 Neon (XHigh)'],
      ['orchestrator:gemini-4-carbon-medium', 'Gemini 4 Carbon (Medium)'],
    ]) {
      const builtArgs = buildAgyModelArgs({ selectedModel: id });
      assert.equal(builtArgs.includes('--model'), false, 'Orchestrator 预设绝不能传 --model 覆盖 settings');
      assert.equal(builtArgs.includes('--dangerously-skip-permissions'), true, '无外部 settings 时必须保留 --dangerously-skip-permissions');
      const sIdx = builtArgs.indexOf('--settings');
      assert.ok(sIdx >= 0);
      const parsedSettings = JSON.parse(builtArgs[sIdx + 1]);
      assert.equal(parsedSettings.model, 'Orchestrator (Neon)');
      assert.equal(parsedSettings.orchestrator?.planner, expectedPlanner);
    }

    const mergedArgs = buildAgyModelArgs({
      selectedModel: 'orchestrator:claude-opus-5-5-high',
      agySettings: JSON.stringify({ showThinking: true, orchestrator: { executor: 'Gemini 4 Hydrogen (High)' } }),
    });
    assert.equal(mergedArgs.includes('--dangerously-skip-permissions'), false, '传入外部 settings 时不额外追加 --dangerously-skip-permissions');
    const mergedJson = JSON.parse(mergedArgs[mergedArgs.indexOf('--settings') + 1]);
    assert.equal(mergedJson.showThinking, true);
    assert.equal(mergedJson.orchestrator.executor, 'Gemini 4 Hydrogen (High)');
    assert.equal(mergedJson.orchestrator.planner, 'Claude Opus 5.5 (High)');

    // 校验 403 / 状态页
    const rootPageRes = await requestBridge({ port, method: 'GET', path: '/' });
    assert.equal(rootPageRes.statusCode, 200, 'GET / 应返回友好状态页而非 403');
    assert.match(rootPageRes.headers['content-type'] || '', /text\/html/);
    assert.equal(rootPageRes.headers['access-control-allow-origin'], undefined, '状态页严禁包含 CORS 头');
    assert.ok(rootPageRes.text.includes('Antigravity 通用浏览器桥接运行中'), '状态页应明确提示服务运行中');
    assert.ok(!rootPageRes.text.includes(token), '状态页严禁泄露 X-Bridge-Token');

    // 校验油猴 @match 匹配边界（含子域、端口与伪造域名拦截）
    assert.equal(matchesUrlPattern('https://www.youtube.com/watch?v=1', 'https://www.youtube.com/*'), true);
    assert.equal(matchesUrlPattern('https://www.youtube.com.evil.com/', 'https://www.youtube.com/*'), false);
    assert.equal(matchesUrlPattern('https://github.com/user/repo', 'https://www.youtube.com/*'), false);
    assert.equal(matchesUrlPattern('https://sub.example.com/a?x=1', 'https://*.example.com/*'), true);
    assert.equal(matchesUrlPattern('https://example.com/a', 'https://*.example.com/*'), true);
    assert.equal(matchesUrlPattern('https://notexample.com/a', 'https://*.example.com/*'), false);
    assert.equal(matchesUrlPattern('http://127.0.0.1:8080/app', 'http://127.0.0.1:8080/*'), true);
    assert.equal(matchesUrlPattern('http://127.0.0.1:9999/app', 'http://127.0.0.1:8080/*'), false);

    const noAuthRes = await requestBridge({ port, method: 'GET', path: '/api/spec' });
    assert.equal(noAuthRes.statusCode, 403, '缺失 X-Bridge-Token 必须返回 403');
    assert.equal(noAuthRes.headers['access-control-allow-origin'], undefined, '响应严禁包含 CORS 头');

    const badAuthRes = await requestBridge({ port, method: 'GET', path: '/api/spec', token: 'wrong-token-value' });
    assert.equal(badAuthRes.statusCode, 403, '错误 X-Bridge-Token 必须返回 403');

    const optionsRes = await requestBridge({ port, method: 'OPTIONS', path: '/api/spec', token });
    assert.equal(optionsRes.statusCode, 403, 'OPTIONS 预检请求必须返回 403');
    assert.equal(optionsRes.headers['access-control-allow-origin'], undefined, 'OPTIONS 响应严禁包含 CORS 头');

    // 2. 校验 sessionId 多轮 turns[] 增量追加与 source 解耦校验
    const sessionId = 'sess-selftest-01';
    const longGoal = '打开列表\n' + Array.from({ length: 40 }, (_, i) => `https://space.bilibili.com/${10000 + i}?from=test`).join('\n');
    const turn1Res = await requestBridge({
      port,
      method: 'POST',
      path: '/api/spec',
      token,
      body: {
        sessionId,
        url: 'https://example.com/dashboard',
        runAt: 'document-idle',
        source: 'harness-picker',
        targets: [
          {
            selector: 'div.toolbar > button.export-btn',
            outerHTMLSnippet: '<button class="export-btn">Export</button>',
            composedPath: ['button.export-btn', 'div.toolbar'],
          },
          {
            selector: 'div.toolbar > button.copy-btn',
            outerHTMLSnippet: '<button class="copy-btn">Copy</button>',
            composedPath: ['button.copy-btn', 'div.toolbar'],
          },
        ],
        devtoolsAiSummary: 'React 异步挂载工具栏按钮',
        userGoal: longGoal,
      },
    });
    assert.equal(turn1Res.statusCode, 200);
    assert.equal(turn1Res.json.turnCount, 1);
    assert.equal(turn1Res.json.spec.matchPattern, 'https://example.com/*');
    assert.equal(turn1Res.json.spec.turns[0].targets?.length, 2, '多选 targets[] 必须完整保留');
    assert.equal(
      turn1Res.json.spec.turns[0].targetSelector,
      'div.toolbar > button.export-btn, div.toolbar > button.copy-btn',
      '缺省 targetSelector 应自动由 targets[] 逗号拼接'
    );
    assert.equal(turn1Res.json.spec.turns[0].userGoal, longGoal, '长 userGoal (> 800 字符) 不得被过早截断');

    const turn2Res = await requestBridge({
      port,
      method: 'POST',
      path: '/api/spec',
      token,
      body: {
        sessionId,
        url: 'https://example.com/dashboard',
        source: 'devtools-console',
        targetSelector: 'div.modal-footer',
        userGoal: '弹窗底部也同步加上复制按钮',
      },
    });
    assert.equal(turn2Res.statusCode, 200);
    assert.equal(turn2Res.json.turnCount, 2, '同一 sessionId 必须累积追加到 turns[]');
    assert.equal(turn2Res.json.spec.turns[0].source, 'harness-picker');
    assert.equal(turn2Res.json.spec.turns[1].source, 'devtools-console');
    assert.equal(turn2Res.json.spec.turns[1].turn, 2);

    const badSourceRes = await requestBridge({
      port,
      method: 'POST',
      path: '/api/spec',
      token,
      body: {
        sessionId,
        url: 'https://example.com/dashboard',
        source: 'unknown-collector',
        targetSelector: 'body',
        userGoal: '测试非法源拦截',
      },
    });
    assert.equal(badSourceRes.statusCode, 400, '非法 source 必须被信任边界拦截');

    // 3. 校验定向派发（屏蔽不匹配域名、优先匹配 sessionId/前台页、防止同域多页重复抢单）+ probe 长轮询 + wait-result
    const unrelatedTabPoll = requestBridge({
      port,
      method: 'GET',
      path: `/api/candidate?url=${encodeURIComponent('https://github.com/trending')}&sessionId=sess-other&visible=1&waitMs=350`,
      token,
    });
    const backgroundSameSitePoll = requestBridge({
      port,
      method: 'GET',
      path: `/api/candidate?url=${encodeURIComponent('https://example.com/settings')}&sessionId=sess-stale&visible=0&waitMs=350`,
      token,
    });
    const pendingCandidatePull = requestBridge({
      port,
      method: 'GET',
      path: `/api/candidate?url=${encodeURIComponent('https://example.com/dashboard')}&sessionId=${encodeURIComponent(sessionId)}&visible=1&waitMs=5000`,
      token,
    });
    await new Promise((r) => setTimeout(r, 40));

    const probeSubmitRes = await requestBridge({
      port,
      method: 'POST',
      path: '/api/candidate',
      token,
      body: {
        sessionId,
        round: 1,
        mode: 'probe',
        scriptCode: 'return document.querySelector(".toolbar")?.parentElement?.className;',
      },
    });
    assert.equal(probeSubmitRes.statusCode, 200);
    const probeCandidateId = probeSubmitRes.json.candidate.candidateId;
    assert.equal(probeSubmitRes.json.candidate.matchPattern, 'https://example.com/*', 'candidate 应自动继承 spec.matchPattern');

    const pulledProbe = await pendingCandidatePull;
    assert.equal(pulledProbe.statusCode, 200, '匹配目标域名与 sessionId 的标签页应立即收到候选包');
    assert.equal(pulledProbe.json.candidateId, probeCandidateId);
    assert.equal(pulledProbe.json.mode, 'probe');

    const [unrelatedRes, bgSameSiteRes] = await Promise.all([unrelatedTabPoll, backgroundSameSitePoll]);
    assert.equal(unrelatedRes.statusCode, 204, '不匹配 matchPattern 的跨站标签页绝不能抢单');
    assert.equal(bgSameSiteRes.statusCode, 204, '同一 candidateId 已派发给目标标签页后，同域旧标签页不得重复领取');

    // 验证同步短轮询也不会把已派发过的 candidateId 再次派发给同域其他标签页
    const duplicatePullRes = await requestBridge({
      port,
      method: 'GET',
      path: `/api/candidate?url=${encodeURIComponent('https://example.com/other')}&waitMs=0`,
      token,
    });
    assert.equal(duplicatePullRes.statusCode, 204, '已派发的 candidateId 短轮询必须返回 204');

    const pendingProbeResult = requestBridge({
      port,
      method: 'GET',
      path: `/api/result?candidateId=${encodeURIComponent(probeCandidateId)}&waitMs=5000`,
      token,
    });

    const hugeProbeText = 'A'.repeat(2000);
    const postProbeRes = await requestBridge({
      port,
      method: 'POST',
      path: '/api/result',
      token,
      body: {
        candidateId: probeCandidateId,
        sessionId,
        round: 1,
        mode: 'probe',
        passed: true,
        evidence: 'probe ok',
        probeOutput: hugeProbeText,
        urlAfter: 'https://example.com/dashboard',
      },
    });
    assert.equal(postProbeRes.statusCode, 200);

    const waitedProbeResult = await pendingProbeResult;
    assert.equal(waitedProbeResult.statusCode, 200, 'wait-result 应阻塞并在结果回传后立即唤醒');
    assert.equal(waitedProbeResult.json.probeOutput.length, 1500, 'probeOutput 必须严格截断至 ≤ 1500 字符');

    // 4. 校验 candidate(mode=run) → wait-result 流转与 maxRounds=3 熔断护栏
    const runSubmitRes = await requestBridge({
      port,
      method: 'POST',
      path: '/api/candidate',
      token,
      body: {
        sessionId,
        round: 2,
        mode: 'run',
        grants: ['GM_addStyle', 'GM_setClipboard'],
        scriptCode: "const btn = document.createElement('button'); btn.dataset.agTask = 'sess-selftest-01'; document.body.appendChild(btn);",
        verifyCode: "return { passed: true, evidence: '已挂载复制按钮' };",
      },
    });
    assert.equal(runSubmitRes.statusCode, 200);
    const runCandidate = runSubmitRes.json.candidate;

    await requestBridge({
      port,
      method: 'POST',
      path: '/api/result',
      token,
      body: {
        candidateId: runCandidate.candidateId,
        sessionId,
        round: 2,
        mode: 'run',
        passed: true,
        evidence: '已挂载复制按钮',
        matchedTargetCount: 1,
        runtimeExceptions: [],
        consoleErrors: [],
        urlAfter: 'https://example.com/dashboard',
      },
    });

    const round4Res = await requestBridge({
      port,
      method: 'POST',
      path: '/api/candidate',
      token,
      body: {
        sessionId,
        round: 4,
        mode: 'run',
        scriptCode: 'console.log(1);',
        verifyCode: 'return { passed: true, evidence: "ok" };',
      },
    });
    assert.equal(round4Res.statusCode, 400, '超过 maxRounds=3 必须触发熔断返回 400');

    // 5. 校验正式脚本打包与 /install/*.user.js 安装路由
    const specOnDisk = await readJsonIfExists(path.join(workspaceDir, 'latest_spec.json'));
    const userJs = buildUserscriptContent({
      slug: 'demo',
      name: 'Demo Copy Markdown',
      spec: specOnDisk,
      candidate: runCandidate,
    });
    await fs.writeFile(path.join(distDir, 'demo.user.js'), userJs, 'utf8');

    const installDemoRes = await requestBridge({ port, method: 'GET', path: '/install/demo.user.js' });
    assert.equal(installDemoRes.statusCode, 200);
    assert.match(installDemoRes.headers['content-type'] || '', /application\/javascript/);
    assert.match(installDemoRes.text, /\/\/ ==UserScript==/);
    assert.match(installDemoRes.text, /@match\s+https:\/\/example\.com\/\*/);
    assert.match(installDemoRes.text, /const AG_SESSION_ID =/);

    const rootWithDistRes = await requestBridge({ port, method: 'GET', path: '/' });
    assert.equal(rootWithDistRes.statusCode, 200);
    assert.ok(rootWithDistRes.text.includes('/install/demo.user.js'), '状态页应列出已打包的 dist 脚本安装链接');

    const installHarnessRes = await requestBridge({ port, method: 'GET', path: '/install/harness.user.js' });
    assert.equal(installHarnessRes.statusCode, 200);
    assert.ok(installHarnessRes.text.includes(token), '/install/harness.user.js 应自动注入当前 Token');

    const traversalRes = await requestBridge({ port, method: 'GET', path: '/install/..%2Fpackage.user.js' });
    assert.equal(traversalRes.statusCode, 400, '路径穿越文件名必须被拦截');

    // 6. 校验存在挂起长轮询时优雅停机不抛异常
    const hangingPoll = requestBridge({
      port,
      method: 'GET',
      path: `/api/candidate?after=${encodeURIComponent(runCandidate.candidateId)}&waitMs=10000`,
      token,
    }).catch(() => null);
    await new Promise((r) => setTimeout(r, 50));
    await instance.close();
    await hangingPoll;

    // 7. 校验 L3 自动唤醒状态流、同会话续聊 (-r)、并发 409、取消执行、POST /api/build-dist 与 wait-spec
    const l3Workspace = path.join(tmpRoot, 'l3-workspace');
    const l3Dist = path.join(tmpRoot, 'l3-dist');
    const l3Calls = [];
    const openedUrls = [];
    let holdRunner = false;
    let releaseHold = null;
    const l3Instance = await createBridgeServer({
      workspaceDir: l3Workspace,
      distDir: l3Dist,
      harnessPath: dummyHarness,
      port: 0,
      autoRun: true,
      openCliWindow: true,
      openWindowFn: async (url) => {
        openedUrls.push(url);
        return { opened: true, url };
      },
      agentRunner: async ({ spec, selectedModel, selectedModelPreset, resumeConversationId, onEvent, signal }) => {
        l3Calls.push({
          sessionId: spec.sessionId,
          turnCount: spec.turns.length,
          resumeConversationId,
          selectedModel,
          planner: selectedModelPreset?.planner || null,
        });
        const convId = resumeConversationId || 'mock-conv-l3-001';
        onEvent?.({ type: 'init', conversationId: convId, model: 'mock-model' });
        onEvent?.({ type: 'tool', toolName: 'write_file', text: '正在编写候选油猴脚本…' });
        if (holdRunner) {
          await new Promise((resolve) => {
            releaseHold = resolve;
            signal?.addEventListener('abort', resolve, { once: true });
          });
          if (signal?.aborted) {
            return { ok: false, cancelled: true, conversationId: convId, summary: '已中止' };
          }
        }
        return {
          ok: true,
          cancelled: false,
          conversationId: convId,
          summary: `第 ${spec.turns.length} 轮脚本已生成`,
        };
      },
    });

    try {
      const l3Port = l3Instance.port;
      const l3Token = l3Instance.token;

      // 校验 /console 独立对话窗口 HTML 安全边界与 X-Console-Token 鉴权
      const consolePageRes = await requestBridge({ port: l3Port, method: 'GET', path: '/console?session=sess-l3-self' });
      assert.equal(consolePageRes.statusCode, 200, 'GET /console 应返回 200 HTML');
      assert.ok(!consolePageRes.text.includes(l3Token), '/console HTML 严禁泄露持久化 X-Bridge-Token');
      assert.ok(consolePageRes.text.includes('id="modelSelect"'), '/console 页面必须包含模型选择器 #modelSelect');
      assert.ok(consolePageRes.text.includes('Claude Opus 5.5 (High)'), '/console 页面必须包含 Claude Opus 5.5 (High)');
      assert.equal(consolePageRes.headers['access-control-allow-origin'], undefined);
      const tokenMatch = consolePageRes.text.match(/const CONSOLE_TOKEN = "([a-f0-9]+)";/);
      assert.ok(tokenMatch, '控制台页面应嵌入独立内存 CONSOLE_TOKEN');
      const consoleTok = tokenMatch[1];

      const unauthConsoleApi = await requestBridge({ port: l3Port, method: 'GET', path: '/console/api/state' });
      assert.equal(unauthConsoleApi.statusCode, 403, '未携带 X-Console-Token 必须拦截返回 403');
      assert.equal(unauthConsoleApi.headers['access-control-allow-origin'], undefined);

      // 校验 4 个入口均拒绝非白名单模型（返回 400）
      const badApiSpecRes = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/spec',
        token: l3Token,
        body: { sessionId: 'sess-bad-model', url: 'https://example.org/app', userGoal: '测试', model: 'gemini-4-hydrogen-low' },
      });
      assert.equal(badApiSpecRes.statusCode, 400, 'POST /api/spec 非法 model 必须返回 400');
      const badAgentRunRes = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/agent/run',
        token: l3Token,
        body: { model: 'gemini-4-hydrogen-low' },
      });
      assert.equal(badAgentRunRes.statusCode, 400, 'POST /api/agent/run 非法 model 必须返回 400');
      const postConsoleJson = (apiPath, payload) => new Promise((resolve, reject) => {
        const body = JSON.stringify(payload);
        const req = http.request({
          hostname: '127.0.0.1',
          port: l3Port,
          path: apiPath,
          method: 'POST',
          headers: {
            'X-Console-Token': consoleTok,
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ statusCode: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('error', reject);
        req.end(body);
      });
      assert.equal((await postConsoleJson('/console/api/followup', { userGoal: '测试', model: 'gemini-4-hydrogen-low' })).statusCode, 400);
      assert.equal((await postConsoleJson('/console/api/run', { model: 'gemini-4-hydrogen-low' })).statusCode, 400);

      // wait-spec 阻塞等待唤醒
      const waitSpecPromise = requestBridge({
        port: l3Port,
        method: 'GET',
        path: '/api/spec/wait?afterTurn=0&waitMs=5000',
        token: l3Token,
      });
      await new Promise((r) => setTimeout(r, 30));

      const l3Turn1 = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/spec',
        token: l3Token,
        body: {
          sessionId: 'sess-l3-self',
          url: 'https://example.org/app',
          source: 'harness-picker',
          targetSelector: '#banner',
          userGoal: '隐藏横幅',
          model: 'orchestrator:claude-opus-5-5-high',
          autoRun: true,
        },
      });
      assert.equal(l3Turn1.statusCode, 200);
      assert.equal(l3Turn1.json.agentTriggered, true, '开启 autoRun 后 POST /api/spec 必须自动触发后台唤醒');
      assert.equal(l3Turn1.json.cliWindowOpened, true, '唤醒 CLI 必须触发打开独立浏览器窗口');
      assert.equal(l3Turn1.json.cliWindowUrl, `http://127.0.0.1:${l3Port}/console?session=sess-l3-self`);
      assert.deepEqual(openedUrls, [`http://127.0.0.1:${l3Port}/console?session=sess-l3-self`]);

      const consoleStateRes = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: l3Port,
          path: '/console/api/state?sessionId=sess-l3-self',
          method: 'GET',
          headers: { 'X-Console-Token': consoleTok },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ statusCode: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('error', reject);
        req.end();
      });
      assert.equal(consoleStateRes.statusCode, 200);
      assert.equal(consoleStateRes.json.spec.sessionId, 'sess-l3-self');

      const waitedSpec = await waitSpecPromise;
      assert.equal(waitedSpec.statusCode, 200);
      assert.equal(waitedSpec.json.sessionId, 'sess-l3-self');

      // 等待 mock runner 完成
      let st1;
      for (let i = 0; i < 20; i += 1) {
        st1 = await requestBridge({
          port: l3Port,
          method: 'GET',
          path: '/api/session/state?sessionId=sess-l3-self',
          token: l3Token,
        });
        if (st1.json?.state?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(l3Calls.length, 1);
      assert.equal(l3Calls[0].resumeConversationId, null, '首轮不得传 resumeConversationId');
      assert.equal(l3Calls[0].selectedModel, 'orchestrator:claude-opus-5-5-high');
      assert.equal(l3Calls[0].planner, 'Claude Opus 5.5 (High)');
      assert.equal(st1.json.state.model, 'orchestrator:claude-opus-5-5-high');
      assert.equal(st1.json.state.modelLabel, 'Orchestrator · Claude Opus 5.5 (High)');
      assert.equal(st1.json.state.agyConversationId, 'mock-conv-l3-001');
      assert.ok(st1.json.state.events.some((e) => e.text.includes('正在编写候选油猴脚本')));

      // 提交候选包 + 通过结果，再调 POST /api/build-dist 更新 distScript
      const l3CandRes = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/candidate',
        token: l3Token,
        body: {
          sessionId: 'sess-l3-self',
          round: 1,
          mode: 'run',
          scriptCode: "const b = document.querySelector('#banner'); if (b) b.style.display = 'none';",
          verifyCode: "return { passed: true, evidence: '已隐藏' };",
        },
      });
      assert.equal(l3CandRes.statusCode, 200);
      await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/result',
        token: l3Token,
        body: {
          candidateId: l3CandRes.json.candidate.candidateId,
          sessionId: 'sess-l3-self',
          round: 1,
          mode: 'run',
          passed: true,
          evidence: '已隐藏',
        },
      });

      const buildDistApiRes = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/build-dist',
        token: l3Token,
        body: { slug: 'l3-demo', name: 'L3 示例脚本' },
      });
      assert.equal(buildDistApiRes.statusCode, 200);
      assert.ok(buildDistApiRes.json.installUrl.endsWith('/install/l3-demo.user.js'));

      // 同会话第 2 轮必须继承 mock-conv-l3-001 续聊，且支持长轮询等待状态推进
      const statePoll = requestBridge({
        port: l3Port,
        method: 'GET',
        path: `/api/session/state?sessionId=sess-l3-self&afterSeq=${st1.json.state.seq + 3}&waitMs=4000`,
        token: l3Token,
      });
      const l3Turn2 = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/spec',
        token: l3Token,
        body: {
          sessionId: 'sess-l3-self',
          url: 'https://example.org/app',
          source: 'harness-picker',
          targetSelector: '#footer',
          userGoal: '底部也隐藏',
          autoRun: true,
        },
      });
      assert.equal(l3Turn2.statusCode, 200);
      const polledState = await statePoll;
      assert.equal(polledState.statusCode, 200);
      assert.equal(polledState.json.changed, true);

      for (let i = 0; i < 20; i += 1) {
        const s = await requestBridge({ port: l3Port, method: 'GET', path: '/api/session/state?sessionId=sess-l3-self', token: l3Token });
        if (s.json?.state?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(l3Calls.length, 2);
      assert.equal(l3Calls[1].resumeConversationId, 'mock-conv-l3-001', '第 2 轮同会话必须复用 conversationId 续聊');

      // 校验运行中防并发 409 与取消执行
      holdRunner = true;
      const slowTurn = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/spec',
        token: l3Token,
        body: {
          sessionId: 'sess-l3-self',
          url: 'https://example.org/app',
          source: 'harness-picker',
          userGoal: '慢任务测试取消',
          autoRun: true,
        },
      });
      assert.equal(slowTurn.statusCode, 200);
      await new Promise((r) => setTimeout(r, 40));

      const conflictTurn = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/spec',
        token: l3Token,
        body: {
          sessionId: 'sess-l3-self',
          url: 'https://example.org/app',
          source: 'harness-picker',
          userGoal: '并发冲突测试',
          autoRun: true,
        },
      });
      assert.equal(conflictTurn.statusCode, 409, 'AI 运行中再次提交 autoRun 必须返回 409 防并发覆盖');

      const cancelRes = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/agent/cancel',
        token: l3Token,
        body: {},
      });
      assert.equal(cancelRes.statusCode, 200);
      assert.equal(cancelRes.json.cancelled, true);
      assert.equal(cancelRes.json.state.status, 'cancelled');
      holdRunner = false;
      if (releaseHold) releaseHold();

      const rerunRes = await requestBridge({
        port: l3Port,
        method: 'POST',
        path: '/api/agent/run',
        token: l3Token,
        body: { sessionId: 'sess-l3-self' },
      });
      assert.equal(rerunRes.statusCode, 200);
      assert.equal(rerunRes.json.cliWindowUrl, `http://127.0.0.1:${l3Port}/console?session=sess-l3-self`);
      for (let i = 0; i < 20; i += 1) {
        const s = await requestBridge({ port: l3Port, method: 'GET', path: '/api/session/state?sessionId=sess-l3-self', token: l3Token });
        if (s.json?.state?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 30));
      }

      // 通过 /console/api/followup 追加一轮追问并验证同会话续聊与模型切换
      const followupRes = await postConsoleJson('/console/api/followup', {
        sessionId: 'sess-l3-self',
        userGoal: '控制台追问第4轮',
        model: 'orchestrator:gemini-4-carbon-high',
      });
      assert.equal(followupRes.statusCode, 200);
      assert.equal(followupRes.json.turnCount, 4);
      for (let i = 0; i < 20; i += 1) {
        const s = await requestBridge({ port: l3Port, method: 'GET', path: '/api/session/state?sessionId=sess-l3-self', token: l3Token });
        if (s.json?.state?.status !== 'running') break;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(l3Calls[l3Calls.length - 1].resumeConversationId, 'mock-conv-l3-001');
      assert.equal(l3Calls[l3Calls.length - 1].selectedModel, 'orchestrator:gemini-4-carbon-high');
      assert.equal(l3Calls[l3Calls.length - 1].planner, 'Gemini 4 Carbon (High)');
    } finally {
      await l3Instance.close().catch(() => {});
    }

    // 8. 校验通用多模式前置提示词、taskMode 校验、mode=exec、/console 空会话直发与 /files 路由
    assert.equal(TASK_MODES.length, 4, '任务模式应包含 auto/direct/userscript/script 共 4 档');
    const promptBaseSpec = {
      sessionId: 'sess-prompt-check',
      url: 'https://example.org/demo',
      turns: [{ turn: 1, userGoal: '打开链接并点击按钮', targetSelector: '#go' }],
    };
    const autoPrompt = buildAgentPrompt({
      spec: { ...promptBaseSpec, taskMode: 'auto' },
      resumeConversationId: null,
      port: 4317,
      workspaceDir,
      distDir,
    });
    assert.ok(autoPrompt.includes('通用自动'), 'auto 前置提示词必须标明通用自动模式');
    assert.ok(autoPrompt.includes('chrome-devtools-mcp') && autoPrompt.includes('Playwright') && autoPrompt.includes('build-dist'));
    const directPrompt = buildAgentPrompt({
      spec: { ...promptBaseSpec, taskMode: 'direct' },
      resumeConversationId: null,
      port: 4317,
      workspaceDir,
      distDir,
    });
    assert.ok(directPrompt.includes('直接操作浏览器（非沙箱）') && directPrompt.includes('严禁改写为油猴脚本'));
    const userscriptPrompt = buildAgentPrompt({
      spec: { ...promptBaseSpec, taskMode: 'userscript' },
      resumeConversationId: null,
      port: 4317,
      workspaceDir,
      distDir,
    });
    assert.ok(userscriptPrompt.includes('油猴脚本（沙箱闭环）') && userscriptPrompt.includes('AG_SESSION_ID') && userscriptPrompt.includes('build-dist'));
    const scriptPrompt = buildAgentPrompt({
      spec: { ...promptBaseSpec, taskMode: 'script' },
      resumeConversationId: null,
      port: 4317,
      workspaceDir,
      distDir,
    });
    assert.ok(scriptPrompt.includes('Playwright') && scriptPrompt.includes('不要打包成油猴'));
    const scriptFollowPrompt = buildAgentPrompt({
      spec: { ...promptBaseSpec, taskMode: 'script' },
      resumeConversationId: 'conv-abc',
      port: 4317,
      workspaceDir,
      distDir,
    });
    assert.ok(scriptFollowPrompt.includes('Playwright') && scriptFollowPrompt.includes('语法/冒烟校验'));

    // 校验空工作区下 /console/api/followup 无前置 spec 亦可直接提取 URL 并启动运行 + taskMode + mode=exec + /files 路由
    const freshWorkspace = path.join(tmpRoot, 'fresh-workspace');
    const freshDist = path.join(tmpRoot, 'fresh-dist');
    const freshCalls = [];
    const freshInstance = await createBridgeServer({
      workspaceDir: freshWorkspace,
      distDir: freshDist,
      harnessPath: dummyHarness,
      port: 0,
      autoRun: true,
      openCliWindow: false,
      agentRunner: async ({ spec }) => {
        freshCalls.push(spec);
        return { ok: true, cancelled: false, conversationId: 'conv-fresh-01', summary: '已直接操作浏览器完成' };
      },
    });
    try {
      const fPort = freshInstance.port;
      const fToken = freshInstance.token;

      // 校验非法 taskMode 在 /api/spec 与 /api/agent/run 返回 400
      const badTaskModeSpec = await requestBridge({
        port: fPort,
        method: 'POST',
        path: '/api/spec',
        token: fToken,
        body: { sessionId: 'sess-bad-mode', url: 'https://example.org', userGoal: '测试', taskMode: 'invalid-mode' },
      });
      assert.equal(badTaskModeSpec.statusCode, 400, '非法 taskMode 必须返回 400');
      const badTaskModeRun = await requestBridge({
        port: fPort,
        method: 'POST',
        path: '/api/agent/run',
        token: fToken,
        body: { taskMode: 'invalid-mode' },
      });
      assert.equal(badTaskModeRun.statusCode, 400, 'POST /api/agent/run 非法 taskMode 必须返回 400');

      // 校验 mode="exec" 无需 verifyCode 即可下发并回传结果
      const execCand = await requestBridge({
        port: fPort,
        method: 'POST',
        path: '/api/candidate',
        token: fToken,
        body: {
          sessionId: 'sess-exec-check',
          round: 1,
          mode: 'exec',
          scriptCode: "document.title = 'updated'; return { title: document.title };",
        },
      });
      assert.equal(execCand.statusCode, 200, 'mode=exec 无需 verifyCode 即可下发');
      assert.equal(execCand.json.candidate.mode, 'exec');
      const execResult = await requestBridge({
        port: fPort,
        method: 'POST',
        path: '/api/result',
        token: fToken,
        body: {
          candidateId: execCand.json.candidate.candidateId,
          sessionId: 'sess-exec-check',
          round: 1,
          mode: 'exec',
          passed: true,
          probeOutput: '{"title":"updated"}',
          evidence: 'title updated',
        },
      });
      assert.equal(execResult.statusCode, 200);
      assert.equal(execResult.json.result.mode, 'exec');

      const fConsolePage = await requestBridge({ port: fPort, method: 'GET', path: '/console' });
      const fTokMatch = fConsolePage.text.match(/const CONSOLE_TOKEN = "([a-f0-9]+)";/);
      assert.ok(fTokMatch);
      const fConsoleTok = fTokMatch[1];
      assert.ok(fConsolePage.text.includes('id="taskModeSelect"'), '/console 页面必须包含任务模式选择器 #taskModeSelect');

      const postFreshFollowup = (payload) => new Promise((resolve, reject) => {
        const body = JSON.stringify(payload);
        const req = http.request({
          hostname: '127.0.0.1',
          port: fPort,
          path: '/console/api/followup',
          method: 'POST',
          headers: {
            'X-Console-Token': fConsoleTok,
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
          },
        }, (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => resolve({ statusCode: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
        });
        req.on('error', reject);
        req.end(body);
      });

      assert.equal((await postFreshFollowup({ userGoal: '测试非法模式', taskMode: 'bogus' })).statusCode, 400);
      const directStartRes = await postFreshFollowup({
        userGoal: '打开 https://example.org/orders 并点击导出按钮',
        taskMode: 'direct',
      });
      assert.equal(directStartRes.statusCode, 200, '空工作区从 /console 直发指令必须成功创建会话');
      assert.equal(directStartRes.json.spec.url, 'https://example.org/orders');
      assert.equal(directStartRes.json.spec.taskMode, 'direct');
      assert.equal(directStartRes.json.spec.turns[0].source, 'console-direct');

      // 校验通用脚本产物在首页 / 与 /files/ 路由展示与越界拦截
      await fs.mkdir(freshDist, { recursive: true });
      await fs.writeFile(path.join(freshDist, 'demo_playwright.py'), 'from playwright.sync_api import sync_playwright\n', 'utf8');
      const homeHtml = await requestBridge({ port: fPort, method: 'GET', path: '/' });
      assert.equal(homeHtml.statusCode, 200);
      assert.ok(homeHtml.text.includes('/files/demo_playwright.py'), '首页状态页应展示 dist/ 下的 Playwright 脚本');
      const fileFetch = await requestBridge({ port: fPort, method: 'GET', path: '/files/demo_playwright.py' });
      assert.equal(fileFetch.statusCode, 200);
      assert.match(fileFetch.text, /sync_playwright/);
      const badFileFetch = await requestBridge({ port: fPort, method: 'GET', path: '/files/..%2Fworkspace%2F.bridge_token' });
      assert.equal(badFileFetch.statusCode, 400, '越界/非法文件名必须拦截');
    } finally {
      await freshInstance.close().catch(() => {});
    }

    console.log('[SELF-TEST PASSED] 全部 35 项协议（含通用多模式提示词路由、mode=exec、/console 空会话直发、/files 产物路由、/console 独立窗口、L3 自动唤醒、续聊、并发拦截与优雅停机）断言通过！');
  } finally {
    await instance.close().catch(() => {});
    await fs.rm(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

/** CLI 主入口 */
async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  const cmd = positional[0] || 'serve';
  const workspaceDir = flags.workspace ? path.resolve(String(flags.workspace)) : path.join(ROOT_DIR, 'workspace');
  const distDir = flags.dist ? path.resolve(String(flags.dist)) : path.join(ROOT_DIR, 'dist');
  const port = flags.port !== undefined ? Number(flags.port) : DEFAULT_PORT;

  if (cmd === 'self-test') {
    await runSelfTest();
    return;
  }

  if (cmd === 'token') {
    const token = await ensureToken(workspaceDir);
    console.log(token);
    return;
  }

  if (cmd === 'serve') {
    const autoRun = !flags['no-auto-run'];
    const openCliWindow = flags['no-open-window'] ? false : undefined;
    const instance = await createBridgeServer({
      workspaceDir,
      distDir,
      port,
      autoRun,
      agyModel: flags['agy-model'] ? String(flags['agy-model']) : undefined,
      agySettings: flags['agy-settings'] ? String(flags['agy-settings']) : undefined,
      agyTimeoutSec: flags['agy-timeout'] !== undefined ? Number(flags['agy-timeout']) : undefined,
      openCliWindow,
    });
    const pidFile = path.join(workspaceDir, '.bridge.pid');
    await fs.writeFile(pidFile, `${process.pid}\n`, 'utf8').catch(() => {});
    console.log(`[Bridge 已启动] 监听地址: ${instance.baseUrl}`);
    console.log(`[L3 自动唤醒] ${autoRun ? `已启用 (${resolveAgyBin()})` : '已禁用 (--no-auto-run)'}`);
    console.log(`[X-Bridge-Token] ${instance.token}`);
    console.log(`[一键安装常驻桥接脚本] ${instance.baseUrl}/install/harness.user.js`);
    const shutdown = async () => {
      await fs.unlink(pidFile).catch(() => {});
      await instance.close();
      process.exit(0);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    return;
  }

  const token = await ensureToken(workspaceDir);
  const pidFile = path.join(workspaceDir, '.bridge.pid');

  if (cmd === 'status') {
    const health = await requestBridge({ port, method: 'GET', path: '/api/health', token }).catch(() => null);
    if (health && health.statusCode === 200 && health.json?.ok) {
      console.log(JSON.stringify({
        online: true,
        url: `http://${DEFAULT_HOST}:${port}`,
        pid: health.json.pid,
        autoRunEnabled: Boolean(health.json.autoRunEnabled),
        runningSessionId: health.json.runningSessionId || null,
      }, null, 2));
      return;
    }
    console.log(JSON.stringify({ online: false, url: `http://${DEFAULT_HOST}:${port}` }, null, 2));
    process.exit(1);
  }

  if (cmd === 'start' || cmd === 'start-bg') {
    const existing = await requestBridge({ port, method: 'GET', path: '/api/health', token }).catch(() => null);
    if (existing && existing.statusCode === 200 && existing.json?.ok) {
      console.log(JSON.stringify({
        ok: true,
        alreadyRunning: true,
        url: `http://${DEFAULT_HOST}:${port}`,
        pid: existing.json.pid,
        autoRunEnabled: Boolean(existing.json.autoRunEnabled),
      }, null, 2));
      return;
    }

    await fs.mkdir(workspaceDir, { recursive: true });
    const logFile = path.join(workspaceDir, 'bridge.log');
    const logFd = fsSync.openSync(logFile, 'a');
    const child = spawn(
      process.execPath,
      [SELF_PATH, 'serve', ...process.argv.slice(3)],
      {
        cwd: ROOT_DIR,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', logFd, logFd],
      }
    );
    child.unref();
    fsSync.closeSync(logFd);

    await fs.writeFile(pidFile, `${child.pid}\n`, 'utf8').catch(() => {});
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      const check = await requestBridge({ port, method: 'GET', path: '/api/health', token }).catch(() => null);
      if (check && check.statusCode === 200 && check.json?.ok) {
        console.log(JSON.stringify({
          ok: true,
          started: true,
          pid: check.json.pid || child.pid,
          url: `http://${DEFAULT_HOST}:${port}`,
          autoRunEnabled: Boolean(check.json.autoRunEnabled),
          logFile,
        }, null, 2));
        return;
      }
      await new Promise((r) => setTimeout(r, 100));
    }

    const tailLog = await fs.readFile(logFile, 'utf8').then((s) => s.slice(-600)).catch(() => '');
    console.error(`启动后台 Bridge 超时 (4000ms)。日志末尾:\n${tailLog}`);
    process.exit(1);
  }

  if (cmd === 'stop' || cmd === 'stop-bg') {
    const health = await requestBridge({ port, method: 'GET', path: '/api/health', token }).catch(() => null);
    let targetPid = health?.statusCode === 200 ? Number(health.json?.pid) : 0;
    if (!targetPid) {
      const rawPid = await fs.readFile(pidFile, 'utf8').catch(() => '');
      targetPid = Number(rawPid.trim()) || 0;
    }
    if (!targetPid) {
      await fs.unlink(pidFile).catch(() => {});
      console.log(JSON.stringify({ ok: true, stopped: false, message: '未发现运行中的 Bridge 进程' }, null, 2));
      return;
    }
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(targetPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } else {
      try {
        process.kill(targetPid, 'SIGTERM');
      } catch {
        // 忽略已退出进程
      }
    }
    await fs.unlink(pidFile).catch(() => {});
    await new Promise((r) => setTimeout(r, 200));
    const afterCheck = await requestBridge({ port, method: 'GET', path: '/api/health', token }).catch(() => null);
    if (afterCheck && afterCheck.statusCode === 200) {
      console.error(`停止进程 PID=${targetPid} 后端口 ${port} 仍在监听`);
      process.exit(1);
    }
    console.log(JSON.stringify({ ok: true, stopped: true, pid: targetPid }, null, 2));
    return;
  }

  if (cmd === 'spec') {
    const res = await requestBridge({ port, method: 'GET', path: '/api/spec', token }).catch(() => null);
    if (res && res.statusCode === 200) {
      console.log(JSON.stringify(res.json, null, 2));
      return;
    }
    const localSpec = await readJsonIfExists(path.join(workspaceDir, 'latest_spec.json'));
    if (!localSpec) {
      console.error('尚未找到 workspace/latest_spec.json');
      process.exit(1);
    }
    console.log(JSON.stringify(localSpec, null, 2));
    return;
  }

  if (cmd === 'submit') {
    const filePath = flags.file
      ? path.resolve(String(flags.file))
      : path.join(workspaceDir, 'candidate.json');
    const candidateInput = await readJsonIfExists(filePath);
    if (!candidateInput) {
      console.error(`未找到候选文件: ${filePath}`);
      process.exit(1);
    }
    const submitRes = await requestBridge({
      port,
      method: 'POST',
      path: '/api/candidate',
      token,
      body: candidateInput,
    });
    if (submitRes.statusCode !== 200) {
      console.error(JSON.stringify(submitRes.json || { error: submitRes.text }, null, 2));
      process.exit(1);
    }

    const submitted = submitRes.json.candidate;
    if (!flags.wait) {
      console.log(JSON.stringify(submitRes.json, null, 2));
      return;
    }

    const waitMs = flags.wait === true ? 15000 : Number(flags.wait);
    const resultRes = await requestBridge({
      port,
      method: 'GET',
      path: `/api/result?candidateId=${encodeURIComponent(submitted.candidateId)}&waitMs=${waitMs}`,
      token,
    });
    console.log(JSON.stringify(resultRes.json, null, 2));
    if (resultRes.statusCode !== 200 || ((submitted.mode === 'run' || submitted.mode === 'exec') && !resultRes.json?.passed)) {
      process.exit(2);
    }
    return;
  }

  if (cmd === 'wait-result') {
    const timeoutMs = flags.timeout !== undefined ? Number(flags.timeout) : 20000;
    const params = new URLSearchParams({ waitMs: String(timeoutMs) });
    if (flags.session) params.set('sessionId', String(flags.session));
    if (flags.round !== undefined) params.set('round', String(flags.round));
    if (flags.mode) params.set('mode', String(flags.mode));
    if (flags['candidate-id']) params.set('candidateId', String(flags['candidate-id']));

    const res = await requestBridge({
      port,
      method: 'GET',
      path: `/api/result?${params.toString()}`,
      token,
    });
    console.log(JSON.stringify(res.json, null, 2));
    if (res.statusCode !== 200) process.exit(1);
    return;
  }

  if (cmd === 'wait-spec') {
    const timeoutMs = flags.timeout !== undefined ? Number(flags.timeout) : 20000;
    const params = new URLSearchParams({ waitMs: String(timeoutMs) });
    if (flags.session) params.set('sessionId', String(flags.session));
    if (flags['after-turn'] !== undefined) params.set('afterTurn', String(flags['after-turn']));

    const res = await requestBridge({
      port,
      method: 'GET',
      path: `/api/spec/wait?${params.toString()}`,
      token,
    });
    console.log(JSON.stringify(res.json, null, 2));
    if (res.statusCode !== 200) process.exit(1);
    return;
  }

  if (cmd === 'build-dist') {
    const slugArg = flags.slug ? String(flags.slug).replace(/\.user\.js$/, '') : undefined;
    const nameArg = flags.name ? String(flags.name) : undefined;
    const descArg = flags.description ? String(flags.description) : undefined;
    const forceArg = Boolean(flags.force);

    // 若本地 Bridge 在线且未自定义外部文件，优先走 HTTP 接口以同步更新浮窗状态与一键安装按钮
    if (!flags.spec && !flags.candidate) {
      const apiRes = await requestBridge({
        port,
        method: 'POST',
        path: '/api/build-dist',
        token,
        body: compactObject({
          slug: slugArg,
          name: nameArg,
          description: descArg,
          force: forceArg,
        }),
      }).catch(() => null);

      if (apiRes) {
        if (apiRes.statusCode === 200) {
          console.log(JSON.stringify(apiRes.json, null, 2));
          return;
        }
        console.error(JSON.stringify(apiRes.json || { error: apiRes.text }, null, 2));
        process.exit(1);
      }
    }

    const specPath = flags.spec ? path.resolve(String(flags.spec)) : path.join(workspaceDir, 'latest_spec.json');
    const candPath = flags.candidate ? path.resolve(String(flags.candidate)) : path.join(workspaceDir, 'candidate.json');
    const resPath = path.join(workspaceDir, 'latest_result.json');

    const [spec, candidate, latestResult] = await Promise.all([
      readJsonIfExists(specPath),
      readJsonIfExists(candPath),
      readJsonIfExists(resPath),
    ]);
    if (!candidate) {
      console.error(`未找到候选脚本文件: ${candPath}`);
      process.exit(1);
    }
    if (!forceArg) {
      if (!latestResult || latestResult.sessionId !== candidate.sessionId || !latestResult.passed) {
        console.error('最新执行结果尚未通过验收 (passed !== true)，拒绝转正输出；如需强制打包请加 --force');
        process.exit(1);
      }
    }

    const slug = slugArg || deriveSlugFromSpec(spec, candidate.sessionId);
    const fileName = `${slug}.user.js`;
    if (!SAFE_SCRIPT_NAME_RE.test(fileName)) {
      console.error(`非法 slug="${slug}"`);
      process.exit(1);
    }

    const content = buildUserscriptContent({
      slug,
      name: nameArg,
      description: descArg,
      spec,
      candidate,
    });
    await fs.mkdir(distDir, { recursive: true });
    const outPath = path.join(distDir, fileName);
    await fs.writeFile(outPath, content, 'utf8');
    console.log(JSON.stringify({
      ok: true,
      slug,
      fileName,
      distFile: outPath,
      installUrl: `http://${DEFAULT_HOST}:${port}/install/${fileName}`,
    }, null, 2));
    return;
  }

  console.error(`未知子命令 "${cmd}"。可用命令: start | stop | status | serve | self-test | token | spec | wait-spec | submit | wait-result | build-dist`);
  process.exit(1);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
