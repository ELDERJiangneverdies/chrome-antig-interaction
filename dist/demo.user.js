// ==UserScript==
// @name         一键复制 Markdown 按钮
// @namespace    https://antigravity.local/userscripts
// @version      1.0.0
// @description  按钮文案定为“复制 MD”，点击时调用 GM_setClipboard 复制页面正文 .report-body 的文本
// @match        http://127.0.0.1:62119/*
// @run-at       document-idle
// @noframes
// @grant        GM_addStyle
// @grant        GM_setClipboard
// ==/UserScript==

(function () {
  'use strict';
  const AG_SESSION_ID = "sess-20261215-c9f1";
  const __agRegisterCleanup = () => {};

GM_addStyle('.ag-copy-md-btn { padding: 8px 14px; cursor: pointer; font-weight: 600; }');
            const bar = document.querySelector("header.real-action-bar");
            if (bar) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'ag-copy-md-btn';
              btn.setAttribute('data-ag-task', AG_SESSION_ID);
              btn.textContent = '复制 MD';
              btn.addEventListener('click', () => {
                const md = document.querySelector('.report-body')?.textContent?.trim() || '';
                GM_setClipboard(md);
              });
              bar.appendChild(btn);
            }
})();
