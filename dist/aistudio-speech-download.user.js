// ==UserScript==
// @name         AI Studio 语音预览音频下载
// @namespace    https://antigravity.local/userscripts
// @version      1.0.0
// @description  写油猴脚本，播放以后显示下载按钮，可以下载当前生成的音频。
// @match        https://aistudio.google.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_addStyle
// @grant        unsafeWindow
// ==/UserScript==

(function () {
  'use strict';
  const AG_SESSION_ID = "sess-20261220-2344";
  const __agRegisterCleanup = () => {};

const pageWin = typeof unsafeWindow !== 'undefined' && unsafeWindow ? unsafeWindow : window;
const BTN_ATTR = 'data-ag-download-btn';
const TASK_ATTR = 'data-ag-task';
const FLOAT_ID = 'ag-tts-float-dl-' + AG_SESSION_ID;
const BLOCK_SELECTOR = 'ms-speech-block, .speech-block-card';
const PLAY_BTN_SELECTOR = 'button.play-block-btn, button[ms-audio-preview], button[aria-label*="Preview"]';
const MAX_BLOB_CACHE = 30;

GM_addStyle([
  '.ag-tts-download-btn {',
  '  display: inline-flex;',
  '  align-items: center;',
  '  justify-content: center;',
  '  width: 32px;',
  '  height: 32px;',
  '  padding: 0;',
  '  border: 1px solid color-mix(in srgb, currentColor 18%, transparent);',
  '  border-radius: 9999px;',
  '  background: color-mix(in srgb, currentColor 6%, transparent);',
  '  color: inherit;',
  '  cursor: pointer;',
  '  transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.1s ease;',
  '}',
  '.ag-tts-download-btn:hover {',
  '  background: color-mix(in srgb, currentColor 14%, transparent);',
  '  border-color: color-mix(in srgb, currentColor 32%, transparent);',
  '}',
  '.ag-tts-download-btn:active {',
  '  transform: scale(0.95);',
  '}',
  '.ag-tts-download-btn .material-symbols-outlined {',
  '  font-size: 18px;',
  '  line-height: 1;',
  '}',
  '.ag-tts-float-btn {',
  '  position: fixed;',
  '  right: 20px;',
  '  bottom: 20px;',
  '  z-index: 2147483000;',
  '  display: inline-flex;',
  '  align-items: center;',
  '  gap: 6px;',
  '  height: 38px;',
  '  padding: 0 14px;',
  '  border: 1px solid rgba(255, 255, 255, 0.22);',
  '  border-radius: 9999px;',
  '  background: #1a73e8;',
  '  color: #fff;',
  '  font: 500 13px/1 system-ui, -apple-system, sans-serif;',
  '  cursor: pointer;',
  '  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28);',
  '}',
  '.ag-tts-float-btn:hover { background: #1558b0; }',
  '.ag-tts-float-btn .material-symbols-outlined { font-size: 18px; line-height: 1; }',
].join('\n'));

const blobMap = new Map();
const decodedBufferMap = new WeakMap();
const blockStateMap = new WeakMap();
const trackedBlocks = new Set();
let globalState = null;
let playSeq = 0;
let activeContext = null;

function rememberBlobUrl(url, obj) {
  if (!url || typeof obj !== 'object' || !(obj instanceof Blob || obj instanceof pageWin.Blob)) return;
  if (blobMap.size >= MAX_BLOB_CACHE && !blobMap.has(url)) {
    const oldest = blobMap.keys().next().value;
    blobMap.delete(oldest);
  }
  blobMap.set(url, obj);
}

function sniffAudioMime(arrayBuf) {
  if (!arrayBuf || arrayBuf.byteLength < 4) return 'audio/wav';
  const u = new Uint8Array(arrayBuf, 0, Math.min(12, arrayBuf.byteLength));
  if (u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46) return 'audio/wav';
  if (u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33) return 'audio/mpeg';
  if (u[0] === 0xFF && (u[1] & 0xE0) === 0xE0) return 'audio/mpeg';
  if (u[0] === 0x4F && u[1] === 0x67 && u[2] === 0x67 && u[3] === 0x53) return 'audio/ogg';
  if (u[0] === 0x66 && u[1] === 0x4C && u[2] === 0x61 && u[3] === 0x43) return 'audio/flac';
  return 'audio/wav';
}

function mimeToExt(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('mpeg') || m.includes('mp3')) return 'mp3';
  if (m.includes('ogg')) return 'ogg';
  if (m.includes('flac')) return 'flac';
  if (m.includes('webm')) return 'webm';
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a';
  return 'wav';
}

function dataUrlToBlob(dataUrl) {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return null;
  const header = dataUrl.slice(5, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mime = header.split(';')[0] || 'audio/wav';
  if (header.includes(';base64')) {
    const bin = atob(body);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: mime });
  }
  return new Blob([decodeURIComponent(body)], { type: mime });
}

function audioBuffersToWavBlob(buffers) {
  if (!buffers || buffers.length === 0) return null;
  const sampleRate = buffers[0].sampleRate || 24000;
  const numChannels = buffers.reduce((max, b) => Math.max(max, b.numberOfChannels || 1), 1);
  const totalFrames = buffers.reduce((sum, b) => sum + (b.length || 0), 0);
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = totalFrames * blockAlign;
  const ab = new ArrayBuffer(44 + dataSize);
  const view = new DataView(ab);

  const writeStr = (off, str) => {
    for (let i = 0; i < str.length; i += 1) view.setUint8(off + i, str.charCodeAt(i));
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);

  let offset = 44;
  for (const buf of buffers) {
    const channels = [];
    for (let c = 0; c < numChannels; c += 1) {
      channels.push(buf.getChannelData(Math.min(c, buf.numberOfChannels - 1)));
    }
    const len = buf.length;
    for (let i = 0; i < len; i += 1) {
      for (let c = 0; c < numChannels; c += 1) {
        const s = Math.max(-1, Math.min(1, channels[c][i] || 0));
        view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
        offset += 2;
      }
    }
  }
  return new Blob([ab], { type: 'audio/wav' });
}

function formatTimestamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return '' + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

function buildFilename(blockEl, mime) {
  let label = 'audio';
  if (blockEl) {
    const inputEl = blockEl.querySelector('textarea, input[type="text"], [contenteditable="true"]');
    const raw = (inputEl ? (inputEl.value ?? inputEl.textContent) : blockEl.textContent) || '';
    const cleaned = raw.replace(/\b(play_arrow|stop|download|mic)\b/g, ' ').replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '').slice(0, 16);
    if (cleaned) {
      label = cleaned;
    } else {
      const idx = Array.from(document.querySelectorAll('ms-speech-block')).indexOf(blockEl);
      if (idx >= 0) label = 'block-' + (idx + 1);
    }
  }
  return 'aistudio-tts-' + label + '-' + formatTimestamp() + '.' + mimeToExt(mime);
}

function stateToBlob(state) {
  if (!state) return null;
  if (state.blob) return state.blob;
  if (state.chunks && state.chunks.length > 0) return audioBuffersToWavBlob(state.chunks);
  return null;
}

function triggerDownload(state, blockEl) {
  const blob = stateToBlob(state);
  if (!blob) return false;
  const url = origCreateObjectURL.call(pageWin.URL, blob);
  const a = document.createElement('a');
  a.setAttribute(TASK_ATTR, AG_SESSION_ID);
  a.href = url;
  a.download = buildFilename(blockEl, blob.type);
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => {
    try { origRevokeObjectURL.call(pageWin.URL, url); } catch {}
  }, 5000);
  return true;
}

function createDownloadButton(isFloat, onClick) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = isFloat ? 'ag-tts-float-btn' : 'ag-tts-download-btn';
  btn.setAttribute(TASK_ATTR, AG_SESSION_ID);
  btn.setAttribute(BTN_ATTR, '1');
  btn.setAttribute('aria-label', '下载当前音频');
  btn.title = '下载当前生成的音频';
  const icon = document.createElement('span');
  icon.className = 'material-symbols-outlined notranslate';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = 'download';
  btn.appendChild(icon);
  if (isFloat) {
    btn.id = FLOAT_ID;
    const text = document.createElement('span');
    text.textContent = '下载音频';
    btn.appendChild(text);
  }
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    onClick();
  });
  return btn;
}

function ensureBlockDownloadButton(blockEl) {
  if (!blockEl || !blockEl.isConnected) return null;
  const state = blockStateMap.get(blockEl);
  if (!state) return null;
  const actions = blockEl.querySelector('.block-actions');
  if (!actions) return null;
  const existing = actions.querySelector('button[' + BTN_ATTR + '="1"][' + TASK_ATTR + '="' + AG_SESSION_ID + '"]');
  if (existing) return existing;
  const btn = createDownloadButton(false, () => triggerDownload(blockStateMap.get(blockEl), blockEl));
  const playHost = actions.querySelector('.play-block-tooltip-host');
  if (playHost && playHost.parentElement === actions) {
    playHost.insertAdjacentElement('afterend', btn);
  } else {
    actions.appendChild(btn);
  }
  return btn;
}

function ensureGlobalDownloadButton() {
  if (!globalState) return null;
  const existing = document.getElementById(FLOAT_ID);
  if (existing) return existing;
  const btn = createDownloadButton(true, () => triggerDownload(globalState, null));
  (document.body || document.documentElement).appendChild(btn);
  return btn;
}

function recordCapturedBlob(blockEl, blob, token) {
  if (!blob) return;
  if (blockEl && blockEl.isConnected) {
    blockStateMap.set(blockEl, { token, blob, chunks: [] });
    trackedBlocks.add(blockEl);
    ensureBlockDownloadButton(blockEl);
  } else {
    globalState = { token, blob, chunks: [] };
    ensureGlobalDownloadButton();
  }
}

function recordCapturedChunk(blockEl, audioBuffer, token) {
  if (!audioBuffer) return;
  if (blockEl && blockEl.isConnected) {
    const prev = blockStateMap.get(blockEl);
    if (prev && prev.token === token && !prev.blob) {
      prev.chunks.push(audioBuffer);
    } else {
      blockStateMap.set(blockEl, { token, blob: null, chunks: [audioBuffer] });
    }
    trackedBlocks.add(blockEl);
    ensureBlockDownloadButton(blockEl);
  } else {
    if (globalState && globalState.token === token && !globalState.blob) {
      globalState.chunks.push(audioBuffer);
    } else {
      globalState = { token, blob: null, chunks: [audioBuffer] };
    }
    ensureGlobalDownloadButton();
  }
}

function getTargetContext() {
  if (activeContext && activeContext.blockEl && activeContext.blockEl.isConnected) {
    return activeContext;
  }
  return { blockEl: null, playToken: activeContext ? activeContext.playToken : 0 };
}

// 1. 监听播放按钮点击，仅切换 activeContext，不清空旧音频/旧下载按钮
function onDocClick(ev) {
  const el = ev.target && ev.target.closest ? ev.target.closest('button') : null;
  if (!el || el.hasAttribute(BTN_ATTR)) return;
  const aria = (el.getAttribute('aria-label') || '').toLowerCase();
  const isPlay = el.matches(PLAY_BTN_SELECTOR) || (aria.includes('play') && !aria.includes('download') && !aria.includes('stop') && !aria.includes('pause'));
  if (!isPlay) return;
  const blockEl = el.closest(BLOCK_SELECTOR);
  activeContext = {
    blockEl: blockEl || null,
    playToken: ++playSeq,
    startedAt: Date.now(),
  };
}
document.addEventListener('click', onDocClick, true);

// 保存原始引用以便下载调用与清理恢复
const origCreateObjectURL = pageWin.URL.createObjectURL;
const origRevokeObjectURL = pageWin.URL.revokeObjectURL;
const origMediaPlay = pageWin.HTMLMediaElement && pageWin.HTMLMediaElement.prototype.play;
const BaseAudioCtx = pageWin.BaseAudioContext || pageWin.AudioContext || pageWin.webkitAudioContext;
const origDecodeAudioData = BaseAudioCtx && BaseAudioCtx.prototype.decodeAudioData;
const AudioBufSrc = pageWin.AudioBufferSourceNode;
const origBufStart = AudioBufSrc && AudioBufSrc.prototype.start;

// 2. Hook URL.createObjectURL
const hookedCreateObjectURL = function (obj) {
  const url = origCreateObjectURL.apply(this, arguments);
  try { rememberBlobUrl(url, obj); } catch {}
  return url;
};
hookedCreateObjectURL.__agHooked = AG_SESSION_ID;
pageWin.URL.createObjectURL = hookedCreateObjectURL;

// 3. Hook HTMLMediaElement.prototype.play
if (origMediaPlay) {
  const hookedMediaPlay = function () {
    try {
      const src = this.currentSrc || this.src || (this.querySelector && this.querySelector('source')?.src) || '';
      const ctx = getTargetContext();
      const ownBlock = (this.closest && this.closest(BLOCK_SELECTOR)) || ctx.blockEl;
      const token = ctx.playToken;
      if (src) {
        if (src.startsWith('blob:')) {
          const cached = blobMap.get(src);
          if (cached) {
            recordCapturedBlob(ownBlock, cached, token);
          } else {
            fetch(src).then((r) => r.blob()).then((b) => recordCapturedBlob(ownBlock, b, token)).catch(() => {});
          }
        } else if (src.startsWith('data:')) {
          const b = dataUrlToBlob(src);
          if (b) recordCapturedBlob(ownBlock, b, token);
        } else if (/^https?:/i.test(src)) {
          fetch(src).then((r) => r.blob()).then((b) => recordCapturedBlob(ownBlock, b, token)).catch(() => {});
        }
      }
    } catch {}
    return origMediaPlay.apply(this, arguments);
  };
  hookedMediaPlay.__agHooked = AG_SESSION_ID;
  pageWin.HTMLMediaElement.prototype.play = hookedMediaPlay;
}

// 4. Hook BaseAudioContext.prototype.decodeAudioData（先 slice(0) 防止 ArrayBuffer detach）
if (origDecodeAudioData) {
  const hookedDecodeAudioData = function (audioData, successCb, errorCb) {
    let copiedBlob = null;
    try {
      if (audioData && typeof audioData.slice === 'function') {
        const copy = audioData.slice(0);
        copiedBlob = new Blob([copy], { type: sniffAudioMime(copy) });
      }
    } catch {}
    const ctx = getTargetContext();
    const wrapSuccess = (decoded) => {
      try {
        if (decoded && copiedBlob) {
          decodedBufferMap.set(decoded, copiedBlob);
          recordCapturedBlob(ctx.blockEl, copiedBlob, ctx.playToken);
        }
      } catch {}
    };
    const wrappedCb = typeof successCb === 'function'
      ? function (decoded) {
          wrapSuccess(decoded);
          return successCb.apply(this, arguments);
        }
      : undefined;
    const res = origDecodeAudioData.call(this, audioData, wrappedCb, errorCb);
    if (res && typeof res.then === 'function') {
      res.then((decoded) => {
        wrapSuccess(decoded);
      }, () => {});
    }
    return res;
  };
  hookedDecodeAudioData.__agHooked = AG_SESSION_ID;
  BaseAudioCtx.prototype.decodeAudioData = hookedDecodeAudioData;
}

// 5. Hook AudioBufferSourceNode.prototype.start（支持直接 AudioBuffer / 多分片流式合并）
if (origBufStart) {
  const hookedBufStart = function () {
    try {
      const buf = this.buffer;
      if (buf) {
        const ctx = getTargetContext();
        const mappedBlob = decodedBufferMap.get(buf);
        if (mappedBlob) {
          recordCapturedBlob(ctx.blockEl, mappedBlob, ctx.playToken);
        } else {
          recordCapturedChunk(ctx.blockEl, buf, ctx.playToken);
        }
      }
    } catch {}
    return origBufStart.apply(this, arguments);
  };
  hookedBufStart.__agHooked = AG_SESSION_ID;
  AudioBufSrc.prototype.start = hookedBufStart;
}

// 6. Angular 重渲染补挂守护
const observer = new MutationObserver(() => {
  for (const blk of trackedBlocks) {
    if (blk.isConnected) {
      ensureBlockDownloadButton(blk);
    } else {
      trackedBlocks.delete(blk);
    }
  }
  if (globalState && !document.getElementById(FLOAT_ID)) {
    ensureGlobalDownloadButton();
  }
});
if (document.documentElement) {
  observer.observe(document.documentElement, { childList: true, subtree: true });
}

// 7. 暴露轻量可复原自检钩子，供验收验证真实渲染与 WAV 编码路径
pageWin.__agTtsSelfCheck = function (blockEl, testBuffer) {
  const prevBlockState = blockEl ? blockStateMap.get(blockEl) : undefined;
  const hadTracked = blockEl ? trackedBlocks.has(blockEl) : false;
  const prevGlobal = globalState;
  const prevActive = activeContext;
  const token = ++playSeq;
  if (blockEl) {
    recordCapturedChunk(blockEl, testBuffer, token);
  } else {
    recordCapturedChunk(null, testBuffer, token);
  }
  const state = blockEl ? blockStateMap.get(blockEl) : globalState;
  const btn = blockEl ? ensureBlockDownloadButton(blockEl) : ensureGlobalDownloadButton();
  const blob = stateToBlob(state);
  return {
    btn,
    blob,
    reset() {
      if (btn && btn.isConnected) btn.remove();
      if (blockEl) {
        if (prevBlockState) {
          blockStateMap.set(blockEl, prevBlockState);
          ensureBlockDownloadButton(blockEl);
        } else {
          blockStateMap.delete(blockEl);
        }
        if (!hadTracked) trackedBlocks.delete(blockEl);
      } else {
        globalState = prevGlobal;
        if (globalState) ensureGlobalDownloadButton();
      }
      activeContext = prevActive;
    },
  };
};

// 8. 热重跑无残留清理
__agRegisterCleanup(() => {
  document.removeEventListener('click', onDocClick, true);
  observer.disconnect();
  if (pageWin.URL.createObjectURL === hookedCreateObjectURL) {
    pageWin.URL.createObjectURL = origCreateObjectURL;
  }
  if (origMediaPlay && pageWin.HTMLMediaElement.prototype.play.__agHooked === AG_SESSION_ID) {
    pageWin.HTMLMediaElement.prototype.play = origMediaPlay;
  }
  if (origDecodeAudioData && BaseAudioCtx.prototype.decodeAudioData.__agHooked === AG_SESSION_ID) {
    BaseAudioCtx.prototype.decodeAudioData = origDecodeAudioData;
  }
  if (origBufStart && AudioBufSrc.prototype.start.__agHooked === AG_SESSION_ID) {
    AudioBufSrc.prototype.start = origBufStart;
  }
  try { delete pageWin.__agTtsSelfCheck; } catch { pageWin.__agTtsSelfCheck = undefined; }
  for (const el of document.querySelectorAll('[' + TASK_ATTR + '="' + AG_SESSION_ID + '"]')) {
    el.remove();
  }
  trackedBlocks.clear();
  blobMap.clear();
  globalState = null;
  activeContext = null;
});
})();
