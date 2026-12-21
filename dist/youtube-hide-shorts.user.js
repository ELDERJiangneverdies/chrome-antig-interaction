// ==UserScript==
// @name         YouTube 隐藏 Shorts
// @namespace    https://antigravity.local/userscripts
// @version      1.0.0
// @description  不显示Shorts。
// @match        https://www.youtube.com/*
// @run-at       document-idle
// @noframes
// @grant        GM_addStyle
// ==/UserScript==

(function () {
  'use strict';
  const AG_SESSION_ID = "sess-20261215-a0be";
  const __agRegisterCleanup = () => {};

GM_addStyle(`
  ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
  ytd-rich-section-renderer:has(ytm-shorts-lockup-view-model),
  ytd-rich-section-renderer:has(ytm-shorts-lockup-view-model-v2),
  ytd-rich-section-renderer:has(a[href^="/shorts/"]),
  ytd-rich-shelf-renderer[is-shorts],
  ytd-reel-shelf-renderer,
  grid-shelf-view-model:has(ytm-shorts-lockup-view-model),
  grid-shelf-view-model:has(ytm-shorts-lockup-view-model-v2),
  grid-shelf-view-model:has(a[href^="/shorts/"]),
  ytd-rich-item-renderer:has(a[href^="/shorts/"]),
  ytd-video-renderer:has(a[href^="/shorts/"]),
  ytd-grid-video-renderer:has(a[href^="/shorts/"]),
  ytd-compact-video-renderer:has(a[href^="/shorts/"]),
  ytd-guide-entry-renderer:has(a[title="Shorts"]),
  ytd-guide-entry-renderer:has(a[href^="/shorts"]),
  ytd-mini-guide-entry-renderer[aria-label="Shorts"],
  ytd-mini-guide-entry-renderer:has(a[title="Shorts"]),
  ytd-mini-guide-entry-renderer:has(a[href^="/shorts"]),
  yt-tab-shape[tab-title="Shorts"] {
    display: none !important;
  }
`);
})();
