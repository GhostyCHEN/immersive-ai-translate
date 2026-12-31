/**
 * Immersive AI Translate — Content Script
 *
 * Features:
 * - Smart DOM block extraction (skips code, inputs, nav chrome, already-Chinese text)
 * - Inline <code> / <kbd> placeholder preservation
 * - Viewport-first lazy translation via IntersectionObserver + SPA MutationObserver
 * - Batched concurrent requests routed through MV3 background worker -> local `agy` server
 * - Bilingual & Translation-Only display modes + 4 visual themes
 * - Draggable Floating Action Pill, Alt/Option+Hover single-block translate, Selection popover
 */

'use strict';

(() => {
  if (window.__IAT_LOADED__) return;
  window.__IAT_LOADED__ = true;
  const IS_TOP_FRAME = window === window.top;

  // -------------------------------------------------------------------------
  // State & Configuration
  // -------------------------------------------------------------------------

  const IGNORED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED',
    'SVG', 'MATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'PICTURE', 'SOURCE',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR',
    'INPUT', 'TEXTAREA', 'SELECT', 'OPTION',
    'NAV', 'FOOTER', 'ASIDE',
  ]);

  const INLINE_CODE_TAGS = new Set(['CODE', 'KBD', 'SAMP', 'VAR']);

  const BLOCK_CANDIDATE_TAGS = new Set([
    'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
    'LI', 'BLOCKQUOTE', 'FIGCAPTION', 'DT', 'DD',
    'SUMMARY', 'CAPTION', 'TD', 'TH',
  ]);

  const LEAF_CONTAINER_TAGS = new Set([
    'DIV', 'SPAN',
  ]);

  const SEMANTIC_BLOCK_SELECTOR = [
    'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
    'li', 'ul', 'ol', 'blockquote', 'pre',
    'table', 'thead', 'tbody', 'tr', 'td', 'th',
    'dl', 'dt', 'dd', 'figure', 'figcaption',
    'details', 'summary', 'main', 'header', 'footer',
    'nav', 'aside', 'article', 'section', 'form', 'hr',
    'button', 'label', '[role="button"]', '[role="option"]', '[role="radio"]', '[role="checkbox"]',
  ].join(',');

  let settings = {
    serverUrl: 'http://127.0.0.1:17865',
    displayMode: 'bilingual',
    style: 'natural',
    theme: 'border',
    model: 'auto-fast',
    effort: 'low',
    showFloatingButton: true,
    showVocabDrawer: true,
    highlightVocab: true,
    hoverTranslate: true,
    selectionTranslate: true,
    studyMode: true,
    tripleSpaceTranslate: true,
    youtubeCaptions: true,
    subtitleSourceLang: 'auto',
    liveCaptionScale: 1,
    liveCaptionBottom: 52,
    batchSize: 6,
    glossary: '',
    autoDomains: [],
    blockedDomains: [],
  };

  let isTranslatingPage = false;
  let hasSentFirstBatch = false;
  let blockIdSeq = 0;
  let activeBatches = 0;
  const MAX_TAB_CONCURRENT_BATCHES = 1;

  function isDomainBlocked() {
    const host = window.location.hostname;
    return Boolean(host && Array.isArray(settings.blockedDomains) && settings.blockedDomains.includes(host));
  }

  /** @type {Map<HTMLElement, {id: string, text: string, codeSnippets: string[], status: string, node: HTMLElement | null}>} */
  const trackedBlocks = new Map();
  /** @type {HTMLElement[]} */
  const pendingQueue = [];
  let flushTimer = null;

  let intersectionObserver = null;
  let mutationObserver = null;
  let mutationDebounceTimer = null;
  let lastErrorToastAt = 0;

  // Hover-to-translate state
  let altPressed = false;
  let hoveredEl = null;

  // Selection popover state
  let selTriggerEl = null;
  let selPopoverEl = null;
  let currentSelectionText = '';

  // Floating button refs
  let fabRoot = null;
  let fabMainBtn = null;
  let fabStatusEl = null;

  // -------------------------------------------------------------------------
  // Messaging Helper
  // -------------------------------------------------------------------------

  function sendMessage(payload) {
    return new Promise((resolve) => {
      try {
        if (!chrome?.runtime?.id) {
          resolve({
            ok: false,
            error: '插件刚更新，请刷新当前网页（⌘+R / F5）后再试。',
            code: 'CONTEXT_INVALIDATED',
          });
          return;
        }
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            const msg = chrome.runtime.lastError.message || '';
            if (/Extension context invalidated/i.test(msg)) {
              resolve({
                ok: false,
                error: '插件刚更新，请刷新当前网页（⌘+R / F5）后再试。',
                code: 'CONTEXT_INVALIDATED',
              });
              return;
            }
            resolve({ ok: false, error: msg, code: 'RUNTIME_ERROR' });
            return;
          }
          resolve(resp || { ok: false, error: '空响应' });
        });
      } catch (err) {
        const msg = err?.message || '扩展通信失败';
        if (/Extension context invalidated/i.test(msg)) {
          resolve({
            ok: false,
            error: '插件刚更新，请刷新当前网页（⌘+R / F5）后再试。',
            code: 'CONTEXT_INVALIDATED',
          });
          return;
        }
        resolve({ ok: false, error: msg, code: 'RUNTIME_ERROR' });
      }
    });
  }

  function updateBadge(text, color = '#2563eb') {
    sendMessage({ type: 'UPDATE_BADGE', text, color });
  }

  // -------------------------------------------------------------------------
  // Toast Notifications
  // -------------------------------------------------------------------------

  let toastTimer = null;
  function showToast(message, isError = false) {
    const existing = document.querySelector('.iat-toast');
    if (existing) existing.remove();
    if (toastTimer) clearTimeout(toastTimer);

    const el = document.createElement('div');
    el.className = `iat-toast${isError ? ' iat-toast-error' : ''}`;
    el.textContent = message;
    document.body.appendChild(el);

    toastTimer = setTimeout(() => {
      el.remove();
    }, isError ? 5200 : 2800);
  }

  function maybeShowErrorToast(errMessage, code) {
    const now = Date.now();
    if (now - lastErrorToastAt < 4000) return;
    lastErrorToastAt = now;

    if (code === 'CONTEXT_INVALIDATED') {
      showToast('插件刚完成更新，请按 ⌘+R / F5 刷新当前网页即可恢复翻译。', true);
      return;
    }
    if (code === 'SERVER_UNREACHABLE') {
      const isWin = /Win/i.test(navigator.platform || navigator.userAgent);
      showToast(
        isWin
          ? '未连接到本地 AI 翻译服务：请先双击项目目录下的 start.bat 启动服务。'
          : '未连接到本地 AI 翻译服务：请先在终端运行 ./start.sh 启动服务。',
        true
      );
    } else if (code === 'AUTH_REQUIRED') {
      showToast('本地 agy 尚未登录：请在终端运行一次 `agy` 完成授权后再试。', true);
    } else {
      showToast(`翻译失败：${errMessage}`, true);
    }
  }

  // -------------------------------------------------------------------------
  // Text Extraction & Filtering
  // -------------------------------------------------------------------------

  function isIgnoredElement(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return true;
    if (IGNORED_TAGS.has(el.tagName)) return true;
    if (el.isContentEditable) return true;
    if (el.getAttribute('translate') === 'no') return true;
    if (el.getAttribute('aria-hidden') === 'true') return true;
    if (el.getAttribute('role') === 'navigation') return true;
    if (
      el.classList?.contains('notranslate') ||
      el.classList?.contains('blob-code') ||
      el.classList?.contains('diff-table') ||
      el.classList?.contains('highlight') ||
      el.classList?.contains('CodeMirror') ||
      el.classList?.contains('monaco-editor')
    ) {
      return true;
    }
    if (
      el.classList?.contains('iat-trans') ||
      el.classList?.contains('iat-fab') ||
      el.classList?.contains('iat-popover') ||
      el.classList?.contains('iat-sel-trigger') ||
      el.classList?.contains('iat-toast') ||
      el.classList?.contains('iat-drawer') ||
      el.classList?.contains('iat-drawer-tab') ||
      el.classList?.contains('iat-yt-caption') ||
      el.classList?.contains('iat-live-bar') ||
      el.classList?.contains('iat-live-pill')
    ) {
      return true;
    }
    return false;
  }

  function hasIgnoredAncestor(el) {
    let cur = el;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (isIgnoredElement(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function isElementVisible(el) {
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * Extract readable text from an element while preserving:
   * - inline <code>/<kbd> as [[0]], [[1]]
   * - inline <a href="...">label</a> as [[L0]]label[[/L0]] so links stay clickable
   */
  function extractBlockContent(el) {
    const codeSnippets = [];
    const linkEntries = [];
    const parts = [];

    function walk(node, insideLink) {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.nodeValue);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;

      const tag = node.tagName;
      if (
        node.classList?.contains('iat-trans') ||
        tag === 'SCRIPT' ||
        tag === 'STYLE' ||
        tag === 'NOSCRIPT' ||
        tag === 'SVG' ||
        tag === 'MATH' ||
        node.getAttribute('aria-hidden') === 'true'
      ) {
        return;
      }

      if (tag === 'BR') {
        parts.push('\n');
        return;
      }

      if (INLINE_CODE_TAGS.has(tag)) {
        const snippet = (node.textContent || '').trim();
        if (snippet && snippet.length <= 120) {
          const idx = codeSnippets.length;
          codeSnippets.push(snippet);
          parts.push(`[[${idx}]]`);
          return;
        }
      }

      // Preserve inline hyperlinks as [[L0]]...[[/L0]] (avoid wrapping whole-block links or nested links)
      if (tag === 'A' && !insideLink && node !== el && node.getAttribute('href')) {
        const href = node.href;
        const linkText = (node.textContent || '').replace(/\s+/g, ' ').trim();
        if (
          href &&
          /^https?:|^mailto:|^\//i.test(node.getAttribute('href')) &&
          linkText.length >= 1 &&
          linkText.length <= 90 &&
          !node.querySelector('code, kbd, pre, img, svg')
        ) {
          const idx = linkEntries.length;
          linkEntries.push({
            href,
            target: node.getAttribute('target') || '',
          });
          parts.push(`[[L${idx}]]${linkText}[[/L${idx}]]`);
          return;
        }
      }

      for (const child of node.childNodes) {
        walk(child, insideLink || tag === 'A');
      }
    }

    walk(el, false);
    const normalized = parts
      .join('')
      .replace(/[ \t\r\f\v]+/g, ' ')
      .replace(/\n\s+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    return { text: normalized, codeSnippets, linkEntries };
  }

  function shouldTranslateText(text) {
    if (!text) return false;
    // Strip code & link placeholders before measuring translatable content
    const stripped = text
      .replace(/\[\[\d+\]\]/g, '')
      .replace(/\[\[\/?L\d+\]\]/g, '')
      .trim();
    if (stripped.length < 3) return false;

    // Skip URLs, emails, paths, pure numbers/symbols
    if (/^(https?:\/\/|www\.|mailto:|\/[\w./-]+$)/i.test(stripped)) return false;
    if (/^[\d\s.,:%+\-–—/()[\]{}#$€£¥@!?'"`~^*=_|\\]+$/.test(stripped)) return false;

    // Skip single short uppercase acronym/token (e.g. "API", "JSON", "v2.4")
    if (/^[A-Za-z0-9_.\-@/#]{1,12}$/.test(stripped) && !/[a-z]{4,}/.test(stripped)) {
      return false;
    }

    // Check Japanese Kana: always translate Japanese to Chinese
    const hasJapaneseKana = /[\u3040-\u30ff]/.test(stripped);
    if (hasJapaneseKana) return true;

    // Check Korean Hangul: always translate Korean to Chinese
    const hasKorean = /[\uac00-\ud7af\u1100-\u11ff]/.test(stripped);
    if (hasKorean) return true;

    // Check Chinese Han ratio vs foreign letters
    const hanMatches = stripped.match(/[\u4e00-\u9fff]/g) || [];
    const foreignMatches = stripped.match(/[A-Za-zÀ-ÖØ-öø-ÿ\u0400-\u04ff\u0370-\u03ff\u0600-\u06ff]/g) || [];

    if (foreignMatches.length < 2) return false;

    const totalLangChars = hanMatches.length + foreignMatches.length;
    const hanRatio = totalLangChars > 0 ? hanMatches.length / totalLangChars : 0;

    // Already predominantly Chinese
    if (hanRatio > 0.55 && foreignMatches.length < 16) {
      return false;
    }

    return true;
  }

  function hasBlockChildWithText(el) {
    // 1. Check any semantic block descendant (e.g. <div id="__next"><main><p>...</p></main></div>)
    const semanticBlocks = el.querySelectorAll(SEMANTIC_BLOCK_SELECTOR);
    for (const desc of semanticBlocks) {
      if (isIgnoredElement(desc)) continue;
      if ((desc.textContent || '').trim().length >= 3) return true;
    }

    // 2. Check direct layout container children (React/Tailwind apps using nested <div>s or option buttons)
    for (const child of el.children) {
      if (isIgnoredElement(child)) continue;
      if (
        child.tagName === 'DIV' ||
        child.tagName === 'SECTION' ||
        child.tagName === 'ARTICLE' ||
        child.tagName === 'MAIN' ||
        child.tagName === 'HEADER' ||
        child.tagName === 'BUTTON' ||
        child.tagName === 'LABEL'
      ) {
        const display = window.getComputedStyle(child).display;
        if (
          display === 'block' ||
          display === 'flex' ||
          display === 'inline-flex' ||
          display === 'grid' ||
          display === 'list-item' ||
          display === 'table' ||
          child.tagName === 'BUTTON' ||
          child.tagName === 'LABEL'
        ) {
          if ((child.textContent || '').trim().length >= 3) return true;
        }
      }
    }
    return false;
  }

  function hasDirectTextContent(el) {
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && node.nodeValue.trim().length >= 3) {
        return true;
      }
    }
    return false;
  }

  function isCandidateBlock(el) {
    if (isIgnoredElement(el)) return false;
    if (hasIgnoredAncestor(el.parentElement)) return false;
    if (el.dataset.iatBlockId) return false;

    const tag = el.tagName;
    if (BLOCK_CANDIDATE_TAGS.has(tag)) {
      // Avoid translating parent container if it wraps child block paragraphs (e.g. <li><p>...</p></li>)
      if ((tag === 'LI' || tag === 'BLOCKQUOTE' || tag === 'TD' || tag === 'TH' || tag === 'DD') && hasBlockChildWithText(el)) {
        return false;
      }
      return true;
    }

    // Support survey/quiz option cards implemented as <button> or <label> (multi-word meaningful text only)
    if (tag === 'BUTTON' || tag === 'LABEL') {
      if (el.closest('header, nav')) return false;
      if (hasBlockChildWithText(el)) return false;
      const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt.length >= 6 && (/\s/.test(txt) || /[\u3040-\u30ff\uac00-\ud7af]/.test(txt))) {
        return true;
      }
      return false;
    }

    if (LEAF_CONTAINER_TAGS.has(tag)) {
      if (tag === 'SPAN') {
        // Only treat block-level spans as standalone blocks
        const display = window.getComputedStyle(el).display;
        if (display === 'inline') return false;
      }
      // Never pick any container that wraps semantic blocks, buttons, labels, or layout child divs
      if (hasBlockChildWithText(el)) return false;
      // Require either direct text or compact inline-only children
      if (!hasDirectTextContent(el) && el.children.length > 6) return false;
      return true;
    }

    return false;
  }

  function collectTranslatableBlocks(root = document.body) {
    if (!root) return [];
    const results = [];
    const visited = new Set();

    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (isIgnoredElement(node)) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let node = walker.currentNode;
    while (node) {
      if (node !== document.body && !visited.has(node) && isCandidateBlock(node)) {
        if (isElementVisible(node)) {
          const { text, codeSnippets, linkEntries } = extractBlockContent(node);
          if (shouldTranslateText(text) && text.length <= 3500) {
            // Skip if an ancestor was already picked
            let parentPicked = false;
            let p = node.parentElement;
            while (p && p !== root) {
              if (visited.has(p) || trackedBlocks.has(p)) {
                parentPicked = true;
                break;
              }
              p = p.parentElement;
            }
            if (!parentPicked) {
              visited.add(node);
              results.push({ el: node, text, codeSnippets, linkEntries });
            }
          }
        }
      }
      node = walker.nextNode();
    }

    return results;
  }

  // -------------------------------------------------------------------------
  // Rendering Translated Text into DOM
  // -------------------------------------------------------------------------

  function appendCodeAwareText(parent, text, codeSnippets) {
    const cleaned = String(text || '').replace(/\[\[\/?L\d+\]\]/g, '');
    if (!codeSnippets || codeSnippets.length === 0) {
      if (cleaned) parent.appendChild(document.createTextNode(cleaned));
      return;
    }
    const parts = cleaned.split(/(\[\[\d+\]\])/g);
    for (const part of parts) {
      const m = part.match(/^\[\[(\d+)\]\]$/);
      if (m) {
        const idx = Number(m[1]);
        if (codeSnippets[idx] !== undefined) {
          const codeEl = document.createElement('code');
          codeEl.className = 'iat-inline-code';
          codeEl.textContent = codeSnippets[idx];
          parent.appendChild(codeEl);
          continue;
        }
      }
      if (part) {
        parent.appendChild(document.createTextNode(part));
      }
    }
  }

  function renderTranslationContent(container, translatedText, codeSnippets, linkEntries) {
    container.textContent = '';
    const hasLinks = Array.isArray(linkEntries) && linkEntries.length > 0;
    if (!hasLinks) {
      appendCodeAwareText(container, translatedText, codeSnippets);
      return;
    }

    const tokenRe = /\[\[L(\d+)\]\]([\s\S]*?)\[\[\/L\1\]\]/g;
    let lastIndex = 0;
    let match;
    while ((match = tokenRe.exec(translatedText)) !== null) {
      if (match.index > lastIndex) {
        appendCodeAwareText(container, translatedText.slice(lastIndex, match.index), codeSnippets);
      }
      const idx = Number(match[1]);
      const innerLabel = match[2];
      const linkMeta = linkEntries[idx];
      if (linkMeta && linkMeta.href) {
        const a = document.createElement('a');
        a.className = 'iat-inline-link';
        a.href = linkMeta.href;
        if (linkMeta.target) {
          a.target = linkMeta.target;
          if (linkMeta.target === '_blank') a.rel = 'noopener noreferrer';
        }
        appendCodeAwareText(a, innerLabel, codeSnippets);
        container.appendChild(a);
      } else {
        appendCodeAwareText(container, innerLabel, codeSnippets);
      }
      lastIndex = tokenRe.lastIndex;
    }
    if (lastIndex < translatedText.length) {
      appendCodeAwareText(container, translatedText.slice(lastIndex), codeSnippets);
    }
  }

  function ensurePlaceholderNode(el, info) {
    if (info.node && info.node.isConnected) return info.node;

    // Capture original computed font metrics for seamless Translation-Only mode
    const cs = window.getComputedStyle(el);
    el.style.setProperty('--iat-fs', cs.fontSize || '16px');
    el.style.setProperty('--iat-lh', cs.lineHeight === 'normal' ? '1.6' : cs.lineHeight);

    const span = document.createElement('span');
    span.className = 'iat-trans iat-loading';
    span.setAttribute('data-iat-for', info.id);
    span.setAttribute('translate', 'no');

    const spinner = document.createElement('span');
    spinner.className = 'iat-spinner';
    const label = document.createElement('span');
    label.textContent = 'AI 翻译中…';
    span.appendChild(spinner);
    span.appendChild(label);

    el.appendChild(span);
    info.node = span;
    return span;
  }

  function applyTranslationToBlock(el, info, translatedText) {
    const node = ensurePlaceholderNode(el, info);
    node.classList.remove('iat-loading', 'iat-error');
    renderTranslationContent(node, translatedText, info.codeSnippets, info.linkEntries);
    el.setAttribute('data-iat-translated', '1');
    info.status = 'done';
  }

  function applyErrorToBlock(el, info, message) {
    const node = ensurePlaceholderNode(el, info);
    node.classList.remove('iat-loading');
    node.classList.add('iat-error');
    node.textContent = `[点击重试] ${message}`;
    node.onclick = (e) => {
      e.stopPropagation();
      e.preventDefault();
      info.status = 'queued';
      node.classList.remove('iat-error');
      node.classList.add('iat-loading');
      node.textContent = '重试翻译中…';
      pendingQueue.unshift(el);
      scheduleFlush();
    };
    info.status = 'error';
  }

  // -------------------------------------------------------------------------
  // Batch Scheduler
  // -------------------------------------------------------------------------

  function updateProgressUI() {
    let done = 0;
    let total = 0;
    for (const info of trackedBlocks.values()) {
      if (info.status !== 'idle') {
        total += 1;
        if (info.status === 'done') done += 1;
      }
    }

    if (fabMainBtn && fabStatusEl) {
      fabMainBtn.classList.toggle('iat-active', isTranslatingPage);
      if (!isTranslatingPage) {
        fabStatusEl.textContent = '';
      } else if (activeBatches > 0 || pendingQueue.length > 0) {
        fabStatusEl.textContent = `${done}/${Math.max(total, done)}`;
      } else {
        fabStatusEl.textContent = done > 0 ? '已译' : '就绪';
      }
    }

    if (!isTranslatingPage) {
      updateBadge('');
    } else if (activeBatches > 0) {
      updateBadge('...', '#0ea5e9');
    } else {
      updateBadge('译', '#2563eb');
    }
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flushQueue();
    }, 110);
  }

  function flushQueue() {
    while (activeBatches < MAX_TAB_CONCURRENT_BATCHES && pendingQueue.length > 0) {
      const configuredMax = Math.max(1, Math.min(15, Number(settings.batchSize) || 6));
      // First-screen fast start: send a compact first batch (max 3 blocks / 900 chars)
      // so the user sees translations almost immediately, then batch larger chunks for scrolling.
      const isFirst = !hasSentFirstBatch;
      const maxItems = isFirst ? Math.min(3, configuredMax) : configuredMax;
      const maxChars = isFirst ? 900 : 2200;

      const batch = [];
      let charCount = 0;

      while (pendingQueue.length > 0 && batch.length < maxItems) {
        const el = pendingQueue[0];
        const info = trackedBlocks.get(el);
        if (!info || !el.isConnected || info.status !== 'queued') {
          pendingQueue.shift();
          continue;
        }
        if (batch.length > 0 && charCount + info.text.length > maxChars) {
          break;
        }
        pendingQueue.shift();
        info.status = 'loading';
        ensurePlaceholderNode(el, info);
        batch.push({ el, info });
        charCount += info.text.length;
      }

      if (batch.length === 0) break;
      hasSentFirstBatch = true;
      processBatch(batch);
    }
    updateProgressUI();
  }

  async function processBatch(batch) {
    activeBatches += 1;
    updateProgressUI();

    try {
      const payloadItems = batch.map(({ info }) => ({
        id: info.id,
        text: info.text,
      }));

      const resp = await sendMessage({
        type: 'TRANSLATE_BATCH',
        items: payloadItems,
        contextTitle: document.title || '',
      });

      if (!resp.ok) {
        const errMsg = resp.error || '翻译失败';
        maybeShowErrorToast(errMsg, resp.code);
        for (const { el, info } of batch) {
          if (el.isConnected) {
            applyErrorToBlock(el, info, resp.code === 'SERVER_UNREACHABLE' ? '本地服务未启动' : errMsg);
          }
        }
        return;
      }

      const resultMap = new Map();
      for (const r of resp.results || []) {
        resultMap.set(String(r.id), r.text);
      }

      for (const { el, info } of batch) {
        if (!el.isConnected) continue;
        // User may have cancelled translation while request was in flight
        if (!trackedBlocks.has(el)) continue;
        const translated = resultMap.get(info.id);
        if (translated) {
          applyTranslationToBlock(el, info, translated);
        } else {
          applyErrorToBlock(el, info, '未返回译文');
        }
      }
    } finally {
      activeBatches -= 1;
      updateProgressUI();
      if (pendingQueue.length > 0) {
        flushQueue();
      }
    }
  }

  // -------------------------------------------------------------------------
  // Page Translation Lifecycle
  // -------------------------------------------------------------------------

  function registerBlocks(blocks) {
    for (const { el, text, codeSnippets, linkEntries } of blocks) {
      if (trackedBlocks.has(el)) continue;
      const id = String(++blockIdSeq);
      el.dataset.iatBlockId = id;
      trackedBlocks.set(el, {
        id,
        text,
        codeSnippets,
        linkEntries: linkEntries || [],
        status: 'idle',
        node: null,
      });
      intersectionObserver?.observe(el);
    }
  }

  function startPageTranslation() {
    if (isTranslatingPage) return;
    isTranslatingPage = true;
    hasSentFirstBatch = false;
    applyVisualAttributes();

    intersectionObserver = new IntersectionObserver(
      (entries) => {
        if (!isTranslatingPage) return;
        let added = false;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const el = entry.target;
          const info = trackedBlocks.get(el);
          if (info && info.status === 'idle') {
            info.status = 'queued';
            pendingQueue.push(el);
            intersectionObserver.unobserve(el);
            added = true;
          }
        }
        if (added) scheduleFlush();
      },
      // Pre-fetch ~1 screen ahead so scrolling feels instantaneous
      { rootMargin: '900px 0px' }
    );

    const blocks = collectTranslatableBlocks(document.body);
    registerBlocks(blocks);

    // Watch for dynamically appended content (infinite scroll, SPA navigation)
    mutationObserver = new MutationObserver((mutations) => {
      if (!isTranslatingPage) return;
      let hasAddedElements = false;
      for (const m of mutations) {
        for (const n of m.addedNodes) {
          if (n.nodeType === Node.ELEMENT_NODE && !isIgnoredElement(n)) {
            hasAddedElements = true;
            break;
          }
        }
        if (hasAddedElements) break;
      }
      if (!hasAddedElements) return;

      if (mutationDebounceTimer) clearTimeout(mutationDebounceTimer);
      mutationDebounceTimer = setTimeout(() => {
        if (!isTranslatingPage) return;
        const fresh = collectTranslatableBlocks(document.body);
        registerBlocks(fresh);
      }, 450);
    });

    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
    });

    updateProgressUI();
    if (blocks.length === 0) {
      showToast('当前页面没有检测到需要翻译的外语段落。');
    }
  }

  function stopPageTranslation() {
    isTranslatingPage = false;

    if (intersectionObserver) {
      intersectionObserver.disconnect();
      intersectionObserver = null;
    }
    if (mutationObserver) {
      mutationObserver.disconnect();
      mutationObserver = null;
    }
    if (mutationDebounceTimer) {
      clearTimeout(mutationDebounceTimer);
      mutationDebounceTimer = null;
    }
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }

    pendingQueue.length = 0;

    for (const [el, info] of trackedBlocks.entries()) {
      if (info.node && info.node.isConnected) {
        info.node.remove();
      }
      el.removeAttribute('data-iat-translated');
      el.removeAttribute('data-iat-block-id');
      el.style.removeProperty('--iat-fs');
      el.style.removeProperty('--iat-lh');
    }
    trackedBlocks.clear();

    // Clean any orphaned nodes (e.g. from hover-translate)
    document.querySelectorAll('.iat-trans').forEach((n) => n.remove());
    document.querySelectorAll('[data-iat-translated]').forEach((el) => {
      el.removeAttribute('data-iat-translated');
      el.removeAttribute('data-iat-block-id');
    });

    updateProgressUI();
  }

  function togglePageTranslation() {
    if (isTranslatingPage) {
      stopPageTranslation();
    } else {
      startPageTranslation();
    }
  }

  function retranslatePage() {
    stopPageTranslation();
    startPageTranslation();
  }

  // -------------------------------------------------------------------------
  // Alt / Option + Hover Single-Block Translation
  // -------------------------------------------------------------------------

  function findClosestTranslatableBlock(target) {
    let cur = target;
    let depth = 0;
    while (cur && cur !== document.body && depth < 6) {
      if (isIgnoredElement(cur)) return null;
      if (BLOCK_CANDIDATE_TAGS.has(cur.tagName) || (LEAF_CONTAINER_TAGS.has(cur.tagName) && !hasBlockChildWithText(cur))) {
        const { text } = extractBlockContent(cur);
        if (shouldTranslateText(text)) return cur;
      }
      cur = cur.parentElement;
      depth += 1;
    }
    return null;
  }

  function clearHoverHighlight() {
    if (hoveredEl) {
      hoveredEl.classList.remove('iat-hover-target');
      hoveredEl = null;
    }
  }

  async function translateSingleBlock(el) {
    if (!el) return;

    // Toggle off if already translated individually
    const existing = trackedBlocks.get(el);
    if (existing && existing.status === 'done') {
      if (existing.node) existing.node.remove();
      el.removeAttribute('data-iat-translated');
      el.removeAttribute('data-iat-block-id');
      trackedBlocks.delete(el);
      return;
    }

    const { text, codeSnippets, linkEntries } = extractBlockContent(el);
    if (!shouldTranslateText(text)) return;

    const id = String(++blockIdSeq);
    el.dataset.iatBlockId = id;
    const info = { id, text, codeSnippets, linkEntries: linkEntries || [], status: 'loading', node: null };
    trackedBlocks.set(el, info);
    ensurePlaceholderNode(el, info);

    const resp = await sendMessage({
      type: 'TRANSLATE_SINGLE',
      text,
      contextTitle: document.title || '',
    });

    if (!resp.ok) {
      maybeShowErrorToast(resp.error || '翻译失败', resp.code);
      applyErrorToBlock(el, info, resp.code === 'SERVER_UNREACHABLE' ? '本地服务未启动' : resp.error);
      return;
    }
    if (el.isConnected) {
      applyTranslationToBlock(el, info, resp.text);
    }
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Alt') {
      altPressed = true;
    }
  });

  document.addEventListener('keyup', (e) => {
    if (e.key === 'Alt') {
      altPressed = false;
      clearHoverHighlight();
    }
  });

  window.addEventListener('blur', () => {
    altPressed = false;
    clearHoverHighlight();
  });

  document.addEventListener(
    'mousemove',
    (e) => {
      if (!altPressed || !settings.hoverTranslate) {
        clearHoverHighlight();
        return;
      }
      const candidate = findClosestTranslatableBlock(e.target);
      if (candidate !== hoveredEl) {
        clearHoverHighlight();
        if (candidate) {
          hoveredEl = candidate;
          hoveredEl.classList.add('iat-hover-target');
        }
      }
    },
    { passive: true }
  );

  document.addEventListener(
    'click',
    (e) => {
      if (altPressed && settings.hoverTranslate && hoveredEl) {
        e.preventDefault();
        e.stopPropagation();
        const target = hoveredEl;
        clearHoverHighlight();
        translateSingleBlock(target);
      }
    },
    true
  );

  // -------------------------------------------------------------------------
  // Selection Translation & English Learning Card Popover
  // -------------------------------------------------------------------------

  let currentSelectionContext = '';

  function removeSelectionUI() {
    if (selTriggerEl) {
      selTriggerEl.remove();
      selTriggerEl = null;
    }
    if (selPopoverEl) {
      selPopoverEl.remove();
      selPopoverEl = null;
    }
  }

  function speakText(text, lang = 'en-US') {
    if (!text || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(String(text));
      utter.lang = lang;
      utter.rate = lang.startsWith('ja') ? 0.92 : 0.94;
      const prefix = lang.split('-')[0];
      const voices = window.speechSynthesis.getVoices();
      const preferred =
        voices.find((v) => v.lang === lang) ||
        voices.find((v) => v.lang?.startsWith(prefix));
      if (preferred) utter.voice = preferred;
      window.speechSynthesis.speak(utter);
    } catch {
      // Best-effort speech synthesis
    }
  }

  function speakEnglish(text, accent = 'en-US') {
    const isJa = /[\u3040-\u30ff]/.test(String(text || ''));
    speakText(text, isJa ? 'ja-JP' : accent);
  }

  function isJapaneseSelection(text) {
    return /[\u3040-\u30ff]/.test(String(text || ''));
  }

  function isEnglishSelection(text) {
    const cleaned = String(text || '').trim();
    if (!cleaned) return false;
    const enChars = (cleaned.match(/[A-Za-z]/g) || []).length;
    const cjkChars = (cleaned.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    return enChars >= 2 && enChars >= cjkChars * 2;
  }

  function isStudyEligibleSelection(text) {
    return isEnglishSelection(text) || isJapaneseSelection(text);
  }

  function shouldOfferSelectionLookup(text) {
    const cleaned = String(text || '').trim();
    if (cleaned.length < 2 || cleaned.length > 2500) return false;
    if (/^(https?:\/\/|www\.|mailto:)/i.test(cleaned)) return false;
    if (/^[\d\s.,:%+\-–—/()[\]{}#$€£¥@!?'"`~^*=_|\\]+$/.test(cleaned)) return false;
    if (isStudyEligibleSelection(cleaned)) return true;
    return shouldTranslateText(cleaned);
  }

  function extractSelectionContext(sel) {
    try {
      if (!sel || sel.rangeCount === 0) return '';
      let node = sel.anchorNode;
      if (!node) return '';
      if (node.nodeType === Node.TEXT_NODE) node = node.parentElement;
      let cur = node;
      let depth = 0;
      while (cur && cur !== document.body && depth < 5) {
        if (BLOCK_CANDIDATE_TAGS.has(cur.tagName) || cur.tagName === 'DIV') {
          const clone = cur.cloneNode(true);
          clone.querySelectorAll?.('.iat-trans').forEach((n) => n.remove());
          const full = (clone.textContent || '').replace(/\s+/g, ' ').trim();
          if (full.length >= 12) {
            return full.slice(0, 320);
          }
        }
        cur = cur.parentElement;
        depth += 1;
      }
    } catch {
      // Ignore context extraction errors
    }
    return '';
  }

  function positionPopover(pop, x, y) {
    const popRect = pop.getBoundingClientRect();
    const rightGutter = drawerOpen ? 352 : 12;
    const maxLeft = Math.max(12, window.innerWidth - popRect.width - rightGutter);
    const left = Math.min(Math.max(12, x), maxLeft);
    const top =
      y + popRect.height + 16 > window.innerHeight
        ? Math.max(12, y - popRect.height - 16)
        : Math.max(12, y + 12);
    pop.style.left = `${left}px`;
    pop.style.top = `${top}px`;
  }

  function renderStudyCard(body, card, contextSentence, actions, copyBtn) {
    body.textContent = '';

    // Save-to-wordbook button
    const saveBtn = document.createElement('button');
    saveBtn.className = 'iat-popover-btn iat-save-btn';
    saveBtn.textContent = '☆ 收藏';
    actions.insertBefore(saveBtn, copyBtn);

    const markSaved = async (wordEntry) => {
      const res = await sendMessage({ type: 'SAVE_WORD', entry: wordEntry });
      if (res?.ok) {
        saveBtn.textContent = '★ 已收藏';
        saveBtn.classList.add('iat-saved');
        showToast(`已将「${wordEntry.word}」加入生词本`);
      }
    };

    if (card.mode === 'word') {
      const firstEx = card.examples?.[0] || {};
      const autoEntry = {
        word: card.word,
        lang: card.lang || (isJapaneseSelection(card.word) ? 'ja' : 'en'),
        phonetic: card.phonetic || '',
        pos: card.pos || '',
        meaning: card.contextMeaning || card.commonMeanings?.[0] || '',
        memoryTip: card.memoryTip || '',
        exampleEn: firstEx.en || '',
        exampleZh: firstEx.zh || '',
        contextSentence,
        sourceTitle: document.title || '',
        sourceUrl: window.location.href,
      };
      // Automatically record every looked-up word/phrase into the side vocabulary panel!
      recordPageVocab(autoEntry, { autoOpen: true });

      if (isWordStarred(card.word)) {
        saveBtn.textContent = '★ 已收藏';
        saveBtn.classList.add('iat-saved');
      }

      const head = document.createElement('div');
      head.className = 'iat-study-head';

      const wordTitle = document.createElement('div');
      wordTitle.className = 'iat-study-word';
      wordTitle.textContent = card.word;
      head.appendChild(wordTitle);

      const metaRow = document.createElement('div');
      metaRow.className = 'iat-study-meta';

      if (card.pos) {
        const posBadge = document.createElement('span');
        posBadge.className = 'iat-study-pos';
        posBadge.textContent = card.pos;
        metaRow.appendChild(posBadge);
      }

      if (card.phonetic) {
        const ph = document.createElement('span');
        ph.className = 'iat-study-phonetic';
        ph.textContent = card.phonetic;
        metaRow.appendChild(ph);
      }

      if (card.lang === 'ja' || isJapaneseSelection(card.word)) {
        const jaBtn = document.createElement('button');
        jaBtn.className = 'iat-tts-btn';
        jaBtn.textContent = '🔊 日语';
        jaBtn.title = '日语朗读';
        jaBtn.onclick = () => speakText(card.word, 'ja-JP');
        metaRow.appendChild(jaBtn);
      } else {
        const usBtn = document.createElement('button');
        usBtn.className = 'iat-tts-btn';
        usBtn.textContent = '🔊 美';
        usBtn.title = '美式发音';
        usBtn.onclick = () => speakText(card.word, 'en-US');

        const ukBtn = document.createElement('button');
        ukBtn.className = 'iat-tts-btn';
        ukBtn.textContent = '🔊 英';
        ukBtn.title = '英式发音';
        ukBtn.onclick = () => speakText(card.word, 'en-GB');

        metaRow.appendChild(usBtn);
        metaRow.appendChild(ukBtn);
      }
      head.appendChild(metaRow);
      body.appendChild(head);

      if (card.contextMeaning) {
        const ctxBox = document.createElement('div');
        ctxBox.className = 'iat-study-context-box';
        ctxBox.innerHTML = '<span class="iat-study-tag">语境释义</span>';
        const txt = document.createElement('span');
        txt.textContent = card.contextMeaning;
        ctxBox.appendChild(txt);
        body.appendChild(ctxBox);
      }

      if (card.commonMeanings?.length) {
        const list = document.createElement('ul');
        list.className = 'iat-study-list';
        for (const m of card.commonMeanings) {
          const li = document.createElement('li');
          li.textContent = m;
          list.appendChild(li);
        }
        body.appendChild(list);
      }

      if (card.memoryTip) {
        const tip = document.createElement('div');
        tip.className = 'iat-study-tip';
        tip.textContent = `💡 助记：${card.memoryTip}`;
        body.appendChild(tip);
      }

      if (card.collocations?.length) {
        const colWrap = document.createElement('div');
        colWrap.className = 'iat-study-chips';
        for (const c of card.collocations) {
          const chip = document.createElement('span');
          chip.className = 'iat-study-chip';
          chip.textContent = c;
          colWrap.appendChild(chip);
        }
        body.appendChild(colWrap);
      }

      if (card.examples?.length) {
        const exWrap = document.createElement('div');
        exWrap.className = 'iat-study-examples';
        for (const ex of card.examples) {
          const item = document.createElement('div');
          item.className = 'iat-study-example';
          const enLine = document.createElement('div');
          enLine.className = 'iat-study-ex-en';
          enLine.textContent = ex.en;
          enLine.title = '点击朗读例句';
          enLine.onclick = () => speakEnglish(ex.en, 'en-US');
          const zhLine = document.createElement('div');
          zhLine.className = 'iat-study-ex-zh';
          zhLine.textContent = ex.zh;
          item.appendChild(enLine);
          item.appendChild(zhLine);
          exWrap.appendChild(item);
        }
        body.appendChild(exWrap);
      }

      saveBtn.onclick = () => markSaved(autoEntry);

      copyBtn.style.display = 'inline-block';
      copyBtn.onclick = async () => {
        const summary = [
          `${card.word} ${card.phonetic} (${card.pos})`,
          card.contextMeaning,
          card.memoryTip ? `助记：${card.memoryTip}` : '',
        ]
          .filter(Boolean)
          .join('\n');
        try {
          await navigator.clipboard.writeText(summary);
          copyBtn.textContent = '已复制';
          setTimeout(() => (copyBtn.textContent = '复制'), 1500);
        } catch {
          copyBtn.textContent = '复制失败';
        }
      };
      return;
    }

    // Sentence study mode
    const transBox = document.createElement('div');
    transBox.className = 'iat-study-sentence-zh';
    transBox.textContent = card.translation;
    body.appendChild(transBox);

    const ttsRow = document.createElement('div');
    ttsRow.className = 'iat-study-meta';
    const speakSentBtn = document.createElement('button');
    speakSentBtn.className = 'iat-tts-btn';
    speakSentBtn.textContent = '🔊 朗读原句';
    speakSentBtn.onclick = () => speakEnglish(card.word, 'en-US');
    ttsRow.appendChild(speakSentBtn);
    body.appendChild(ttsRow);

    if (card.keyVocab?.length) {
      const secTitle = document.createElement('div');
      secTitle.className = 'iat-study-section-title';
      secTitle.textContent = '核心生词与表达（点击 ☆ 收藏）';
      body.appendChild(secTitle);

      const vocabList = document.createElement('div');
      vocabList.className = 'iat-study-vocab-list';
      for (const v of card.keyVocab) {
        const row = document.createElement('div');
        row.className = 'iat-study-vocab-row';

        const left = document.createElement('div');
        left.className = 'iat-study-vocab-info';
        const wSpan = document.createElement('strong');
        wSpan.textContent = v.word;
        wSpan.className = 'iat-study-vocab-word';
        wSpan.title = '点击发音';
        wSpan.onclick = () => speakEnglish(v.word, 'en-US');
        left.appendChild(wSpan);
        if (v.phonetic) {
          const pSpan = document.createElement('span');
          pSpan.className = 'iat-study-phonetic';
          pSpan.textContent = ` ${v.phonetic}`;
          left.appendChild(pSpan);
        }
        const mSpan = document.createElement('div');
        mSpan.className = 'iat-study-vocab-meaning';
        mSpan.textContent = v.meaning;
        left.appendChild(mSpan);

        const miniSave = document.createElement('button');
        miniSave.className = 'iat-tts-btn';
        miniSave.textContent = '☆';
        miniSave.title = `收藏「${v.word}」到生词本`;
        miniSave.onclick = async () => {
          const vEntry = {
            word: v.word,
            phonetic: v.phonetic || '',
            pos: '',
            meaning: v.meaning || '',
            contextSentence: card.word,
            sourceTitle: document.title || '',
            sourceUrl: window.location.href,
          };
          recordPageVocab(vEntry, { autoOpen: false });
          const res = await sendMessage({ type: 'SAVE_WORD', entry: vEntry });
          if (res?.ok) {
            miniSave.textContent = '★';
            showToast(`已收藏「${v.word}」`);
          }
        };

        row.appendChild(left);
        row.appendChild(miniSave);
        vocabList.appendChild(row);
      }
      body.appendChild(vocabList);
    }

    if (card.grammarTip) {
      const tip = document.createElement('div');
      tip.className = 'iat-study-tip';
      tip.textContent = `📝 句式亮点：${card.grammarTip}`;
      body.appendChild(tip);
    }

    saveBtn.onclick = () =>
      markSaved({
        word: card.word.slice(0, 120),
        phonetic: '',
        pos: 'sentence',
        meaning: card.translation,
        memoryTip: card.grammarTip || '',
        contextSentence,
        sourceTitle: document.title || '',
        sourceUrl: window.location.href,
      });

    copyBtn.style.display = 'inline-block';
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(card.translation);
        copyBtn.textContent = '已复制';
        setTimeout(() => (copyBtn.textContent = '复制'), 1500);
      } catch {
        copyBtn.textContent = '复制失败';
      }
    };
  }

  async function openSelectionPopover(text, x, y, contextSentence = '') {
    removeSelectionUI();
    const cleaned = String(text || '').trim();
    if (!cleaned) return;

    const useStudyCard = Boolean(settings.studyMode !== false && isStudyEligibleSelection(cleaned));
    const isJaCard = isJapaneseSelection(cleaned);

    const pop = document.createElement('div');
    pop.className = `iat-popover${useStudyCard ? ' iat-popover-study' : ''}`;
    pop.setAttribute('translate', 'no');

    const header = document.createElement('div');
    header.className = 'iat-popover-header';
    header.innerHTML = useStudyCard
      ? isJaCard
        ? '<span>日语精学词典</span>'
        : '<span>英语精学词典</span>'
      : '<span>沉浸 AI 翻译</span>';

    const actions = document.createElement('div');
    actions.className = 'iat-popover-actions';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'iat-popover-btn';
    copyBtn.textContent = '复制';
    copyBtn.style.display = 'none';

    const closeBtn = document.createElement('button');
    closeBtn.className = 'iat-popover-btn';
    closeBtn.textContent = '关闭';
    closeBtn.onclick = () => removeSelectionUI();

    actions.appendChild(copyBtn);
    actions.appendChild(closeBtn);
    header.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'iat-popover-body';

    const origDiv = document.createElement('div');
    origDiv.className = 'iat-popover-orig';
    origDiv.textContent = cleaned.length > 260 ? `${cleaned.slice(0, 260)}…` : cleaned;

    const resultDiv = document.createElement('div');
    resultDiv.innerHTML = useStudyCard
      ? '<span class="iat-spinner"></span> 正在生成音标、语境释义与例句…'
      : '<span class="iat-spinner"></span> 正在调用本地 AI 翻译…';

    body.appendChild(origDiv);
    body.appendChild(resultDiv);
    pop.appendChild(header);
    pop.appendChild(body);
    document.body.appendChild(pop);
    selPopoverEl = pop;
    positionPopover(pop, x, y);

    if (useStudyCard) {
      const resp = await sendMessage({
        type: 'STUDY_SELECTION',
        text: cleaned,
        contextSentence: contextSentence || currentSelectionContext || '',
        contextTitle: document.title || '',
      });

      if (!pop.isConnected) return;
      if (!resp.ok || !resp.card) {
        resultDiv.style.color = '#ef4444';
        resultDiv.textContent = resp.error || '英语精学解析失败';
        return;
      }

      renderStudyCard(body, resp.card, contextSentence || currentSelectionContext || '', actions, copyBtn);
      positionPopover(pop, x, y);
      return;
    }

    const resp = await sendMessage({
      type: 'TRANSLATE_SINGLE',
      text: cleaned,
      contextTitle: document.title || '',
    });

    if (!pop.isConnected) return;
    if (!resp.ok) {
      resultDiv.style.color = '#ef4444';
      resultDiv.textContent = resp.error || '翻译失败';
      return;
    }

    resultDiv.textContent = resp.text;
    copyBtn.style.display = 'inline-block';
    copyBtn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(resp.text);
        copyBtn.textContent = '已复制';
        setTimeout(() => (copyBtn.textContent = '复制'), 1500);
      } catch {
        copyBtn.textContent = '复制失败';
      }
    };
  }

  document.addEventListener('mouseup', (e) => {
    if (e.target.closest?.('.iat-popover, .iat-sel-trigger, .iat-fab, .iat-drawer, .iat-drawer-tab')) return;
    if (selPopoverEl) {
      removeSelectionUI();
    }
    if (!settings.selectionTranslate || isDomainBlocked()) return;

    setTimeout(() => {
      const sel = window.getSelection();
      const text = sel ? sel.toString().trim() : '';
      if (selTriggerEl) {
        selTriggerEl.remove();
        selTriggerEl = null;
      }

      if (!shouldOfferSelectionLookup(text)) return;

      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;

      currentSelectionText = text;
      currentSelectionContext = extractSelectionContext(sel);
      const isStudy = settings.studyMode !== false && isStudyEligibleSelection(text);

      // Option/Alt + double-click opens English study card directly!
      if (e.detail >= 2 && e.altKey) {
        openSelectionPopover(currentSelectionText, e.clientX, e.clientY, currentSelectionContext);
        return;
      }

      const btn = document.createElement('button');
      btn.className = 'iat-sel-trigger';
      btn.textContent = isStudy ? '词' : '译';
      btn.title = isStudy ? '英语精学词典（音标 / 语境释义 / 生词本）' : '使用本地 AI 翻译选中内容';
      btn.style.left = `${Math.min(window.innerWidth - 44, e.clientX + 8)}px`;
      btn.style.top = `${Math.max(12, e.clientY - 36)}px`;
      btn.onmousedown = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
      };
      btn.onclick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        openSelectionPopover(currentSelectionText, e.clientX, e.clientY, currentSelectionContext);
      };
      document.body.appendChild(btn);
      selTriggerEl = btn;
    }, 10);
  });

  document.addEventListener('mousedown', (e) => {
    if (e.target.closest?.('.iat-popover, .iat-sel-trigger')) return;
    removeSelectionUI();
  });

  // -------------------------------------------------------------------------
  // Floating Reading Vocabulary Side Panel (Auto-Record + Quiz Self-Test)
  // -------------------------------------------------------------------------

  const PAGE_VOCAB_STORAGE_KEY = `iat_page_vocab:${window.location.pathname}`;
  const PAGE_SUMMARY_STORAGE_KEY = `iat_page_summary:${window.location.pathname}`;
  let pageVocab = [];
  let pageSummary = '';
  let isExtractingVocab = false;
  let globalWordbook = [];
  let drawerOpen = false;
  let userCollapsedDrawer = false;
  let drawerTab = 'page'; // 'page' | 'all' | 'review'
  let quizMode = false;
  let revealedKeys = new Set();
  let drawerSearch = '';
  let reviewAnswerShown = false;
  let sessionReviewedCount = 0;

  let drawerTabBtn = null;
  let drawerTabCountEl = null;
  let drawerEl = null;
  let drawerListEl = null;
  let drawerPageTabBtn = null;
  let drawerAllTabBtn = null;
  let drawerReviewTabBtn = null;
  let drawerQuizBtn = null;
  let drawerResetQuizBtn = null;
  let drawerHighlightBtn = null;
  let drawerExtractBtn = null;
  let drawerSummaryEl = null;
  let drawerSearchInput = null;
  let drawerClearPageBtn = null;
  const jumpCursorMap = new Map();

  // -------------------------------------------------------------------------
  // In-Page Vocabulary Highlighter & Jump-to-Context (v1.5.0)
  // -------------------------------------------------------------------------

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function clearVocabHighlights() {
    document.querySelectorAll('mark.iat-vocab-hl').forEach((mark) => {
      const parent = mark.parentNode;
      if (!parent) return;
      parent.replaceChild(document.createTextNode(mark.textContent || ''), mark);
      parent.normalize();
    });
  }

  function getCombinedVocabMap() {
    const map = new Map();
    for (const it of globalWordbook) {
      const k = wordKey(it.word);
      if (k && k.length >= 2 && k.length <= 42 && /^[a-z0-9\s'-]+$/i.test(k)) {
        map.set(k, it);
      }
    }
    for (const it of pageVocab) {
      const k = wordKey(it.word);
      if (k && k.length >= 2 && k.length <= 42 && /^[a-z0-9\s'-]+$/i.test(k)) {
        map.set(k, it);
      }
    }
    return map;
  }

  let highlightTimer = null;
  function scheduleVocabHighlight() {
    if (highlightTimer) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightTimer = null;
      applyVocabHighlights();
    }, 180);
  }

  function applyVocabHighlights() {
    clearVocabHighlights();
    if (settings.highlightVocab === false || isDomainBlocked() || !document.body) return;

    const vocabMap = getCombinedVocabMap();
    if (vocabMap.size === 0) return;

    const words = Array.from(vocabMap.keys())
      .sort((a, b) => b.length - a.length)
      .slice(0, 120);
    const re = new RegExp(`\\b(${words.map(escapeRegExp).join('|')})\\b`, 'gi');

    const skipTags = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'CODE', 'PRE', 'KBD', 'SAMP', 'VAR',
      'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'BUTTON', 'SVG', 'MATH', 'MARK',
    ]);

    const textNodes = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || node.nodeValue.trim().length < 2) return NodeFilter.FILTER_REJECT;
        const p = node.parentElement;
        if (!p) return NodeFilter.FILTER_REJECT;
        if (skipTags.has(p.tagName) || p.isContentEditable) return NodeFilter.FILTER_REJECT;
        if (p.closest('.iat-trans, .iat-drawer, .iat-drawer-tab, .iat-popover, .iat-fab, .iat-toast, .iat-vocab-hl')) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let n;
    while ((n = walker.nextNode())) {
      textNodes.push(n);
    }

    let totalMarks = 0;
    const MAX_MARKS = 260;

    for (const textNode of textNodes) {
      if (totalMarks >= MAX_MARKS) break;
      const text = textNode.nodeValue;
      re.lastIndex = 0;
      if (!re.test(text)) continue;

      re.lastIndex = 0;
      const frag = document.createDocumentFragment();
      let lastIdx = 0;
      let match;

      while ((match = re.exec(text)) !== null && totalMarks < MAX_MARKS) {
        if (match.index > lastIdx) {
          frag.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
        }
        const matchedText = match[0];
        const key = matchedText.toLowerCase();
        const meta = vocabMap.get(key);

        const mark = document.createElement('mark');
        mark.className = 'iat-vocab-hl';
        mark.dataset.iatWord = key;
        mark.textContent = matchedText;
        mark.title = meta
          ? `${meta.word}${meta.phonetic ? ` ${meta.phonetic}` : ''} — ${meta.meaning || ''}`
          : matchedText;
        mark.onclick = (e) => {
          if (e.altKey) return;
          e.stopPropagation();
          speakEnglish(matchedText, 'en-US');
          if (settings.showVocabDrawer !== false) {
            setDrawerOpen(true, true);
            focusDrawerWord(key);
          }
        };

        frag.appendChild(mark);
        lastIdx = re.lastIndex;
        totalMarks += 1;
      }

      if (lastIdx > 0) {
        if (lastIdx < text.length) {
          frag.appendChild(document.createTextNode(text.slice(lastIdx)));
        }
        textNode.parentNode?.replaceChild(frag, textNode);
      }
    }
  }

  function focusDrawerWord(key) {
    if (!drawerListEl) return;
    let card = drawerListEl.querySelector(`.iat-vcard[data-iat-word="${CSS.escape(key)}"]`);
    if (!card) {
      drawerTab = drawerTab === 'page' ? 'all' : 'page';
      renderVocabDrawer();
      card = drawerListEl.querySelector(`.iat-vcard[data-iat-word="${CSS.escape(key)}"]`);
    }
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
      card.classList.remove('iat-vcard-flash');
      void card.offsetWidth;
      card.classList.add('iat-vcard-flash');
    }
  }

  function jumpToWordInPage(word) {
    const key = wordKey(word);
    let marks = Array.from(document.querySelectorAll(`mark.iat-vocab-hl[data-iat-word="${CSS.escape(key)}"]`));
    if (marks.length === 0 && settings.highlightVocab !== false) {
      applyVocabHighlights();
      marks = Array.from(document.querySelectorAll(`mark.iat-vocab-hl[data-iat-word="${CSS.escape(key)}"]`));
    }
    if (marks.length === 0) {
      showToast(`当前页面正文中未找到「${word}」`);
      return;
    }
    const prevIdx = jumpCursorMap.get(key) ?? -1;
    const nextIdx = (prevIdx + 1) % marks.length;
    jumpCursorMap.set(key, nextIdx);

    const target = marks[nextIdx];
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.remove('iat-vocab-spotlight');
    void target.offsetWidth;
    target.classList.add('iat-vocab-spotlight');
    if (marks.length > 1) {
      showToast(`定位「${word}」(${nextIdx + 1}/${marks.length})`);
    }
  }

  function loadPageVocabFromSession() {
    try {
      const raw = sessionStorage.getItem(PAGE_VOCAB_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) pageVocab = parsed;
      pageSummary = sessionStorage.getItem(PAGE_SUMMARY_STORAGE_KEY) || '';
    } catch {
      pageVocab = [];
      pageSummary = '';
    }
  }

  function extractReadableArticleText() {
    const root = document.querySelector('article, main, [role="main"]') || document.body;
    const blocks = collectTranslatableBlocks(root);
    const joined = blocks
      .map((b) => b.text.replace(/\[\[\d+\]\]/g, '').replace(/\[\[\/?L\d+\]\]/g, '').trim())
      .filter((t) => t.length >= 20)
      .join('\n\n');
    return joined.slice(0, 6000);
  }

  async function runAiVocabExtraction() {
    if (isExtractingVocab) return;
    const articleText = extractReadableArticleText();
    if (articleText.length < 60) {
      showToast('当前页面没有足够的英文正文供 AI 提炼难词。', true);
      return;
    }

    isExtractingVocab = true;
    if (drawerExtractBtn) {
      drawerExtractBtn.disabled = true;
      drawerExtractBtn.textContent = '✨ 提炼中…';
    }

    try {
      const resp = await sendMessage({
        type: 'EXTRACT_PAGE_VOCAB',
        articleText,
        contextTitle: document.title || '',
        count: 10,
      });

      if (!resp?.ok) {
        maybeShowErrorToast(resp?.error || 'AI 提炼生词失败', resp?.code);
        return;
      }

      if (resp.summary) {
        pageSummary = resp.summary;
        try {
          sessionStorage.setItem(PAGE_SUMMARY_STORAGE_KEY, pageSummary);
        } catch {}
      }

      const items = Array.isArray(resp.items) ? resp.items : [];
      // Insert in reverse so top item stays first
      for (const it of [...items].reverse()) {
        recordPageVocab(
          {
            ...it,
            sourceTitle: document.title || '',
            sourceUrl: window.location.href,
          },
          { autoOpen: false }
        );
      }

      drawerTab = 'page';
      renderVocabDrawer();
      scheduleVocabHighlight();
      showToast(`✨ AI 已提炼 ${items.length} 个核心生词并自动高亮原文！`);
    } finally {
      isExtractingVocab = false;
      if (drawerExtractBtn) {
        drawerExtractBtn.disabled = false;
        drawerExtractBtn.textContent = '✨ AI 挑词';
      }
    }
  }

  function persistPageVocabToSession() {
    try {
      sessionStorage.setItem(PAGE_VOCAB_STORAGE_KEY, JSON.stringify(pageVocab.slice(0, 120)));
    } catch {
      // Ignore quota errors
    }
  }

  function wordKey(w) {
    return String(w || '').trim().toLowerCase();
  }

  function isWordStarred(word) {
    const k = wordKey(word);
    return globalWordbook.some((it) => wordKey(it.word) === k);
  }

  function recordPageVocab(entry, { autoOpen = false } = {}) {
    const k = wordKey(entry?.word);
    if (!k) return;
    pageVocab = [
      {
        word: String(entry.word || '').trim(),
        phonetic: String(entry.phonetic || ''),
        pos: String(entry.pos || ''),
        meaning: String(entry.meaning || ''),
        memoryTip: String(entry.memoryTip || ''),
        exampleEn: String(entry.exampleEn || ''),
        exampleZh: String(entry.exampleZh || ''),
        contextSentence: String(entry.contextSentence || ''),
        sourceTitle: String(entry.sourceTitle || document.title || ''),
        sourceUrl: String(entry.sourceUrl || window.location.href),
        recordedAt: Date.now(),
      },
      ...pageVocab.filter((it) => wordKey(it.word) !== k),
    ].slice(0, 120);
    persistPageVocabToSession();

    if (autoOpen && settings.showVocabDrawer !== false && !isDomainBlocked() && !userCollapsedDrawer && !drawerOpen) {
      setDrawerOpen(true, false);
    }
    renderVocabDrawer();
    scheduleVocabHighlight();
    pulseDrawerTab();
  }

  function pulseDrawerTab() {
    if (!drawerTabBtn) return;
    drawerTabBtn.classList.remove('iat-pulse');
    void drawerTabBtn.offsetWidth;
    drawerTabBtn.classList.add('iat-pulse');
  }

  function setDrawerOpen(open, byUser = true) {
    drawerOpen = Boolean(open);
    if (byUser) {
      userCollapsedDrawer = !drawerOpen;
    }
    if (drawerEl) drawerEl.classList.toggle('iat-drawer-open', drawerOpen);
    if (drawerTabBtn) drawerTabBtn.classList.toggle('iat-drawer-tab-hidden', drawerOpen);
    if (drawerOpen) renderVocabDrawer();
  }

  function syncVocabDrawerVisibility() {
    const hidden = settings.showVocabDrawer === false || isDomainBlocked();
    if (drawerTabBtn) {
      drawerTabBtn.classList.toggle('iat-hidden', hidden);
      if (!hidden) drawerTabBtn.classList.toggle('iat-drawer-tab-hidden', drawerOpen);
    }
    if (drawerEl) {
      drawerEl.classList.toggle('iat-hidden', hidden);
      if (hidden) drawerOpen = false;
    }
  }

  function renderVocabDrawer() {
    if (!drawerEl || !drawerListEl) return;

    if (drawerTabCountEl) {
      drawerTabCountEl.textContent = pageVocab.length > 0 ? String(pageVocab.length) : '';
    }
    if (drawerPageTabBtn) {
      drawerPageTabBtn.textContent = `本页 (${pageVocab.length})`;
      drawerPageTabBtn.classList.toggle('iat-active', drawerTab === 'page');
    }
    if (drawerAllTabBtn) {
      drawerAllTabBtn.textContent = `生词本 (${globalWordbook.length})`;
      drawerAllTabBtn.classList.toggle('iat-active', drawerTab === 'all');
    }
    const dueWords = getDueReviewWords();
    if (drawerReviewTabBtn) {
      drawerReviewTabBtn.textContent = dueWords.length > 0 ? `🧠 复习 (${dueWords.length})` : '🧠 复习';
      drawerReviewTabBtn.classList.toggle('iat-active', drawerTab === 'review');
    }
    if (drawerQuizBtn) {
      drawerQuizBtn.classList.toggle('iat-active', quizMode);
      drawerQuizBtn.classList.toggle('iat-hidden', drawerTab === 'review');
      drawerQuizBtn.textContent = quizMode ? '👁 退出自测' : '🙈 自测';
    }
    if (drawerResetQuizBtn) {
      drawerResetQuizBtn.classList.toggle('iat-hidden', drawerTab === 'review' || !quizMode || revealedKeys.size === 0);
    }
    if (drawerHighlightBtn) {
      drawerHighlightBtn.classList.toggle('iat-active', settings.highlightVocab !== false);
    }
    if (drawerSummaryEl) {
      const showSummary = drawerTab === 'page' && Boolean(pageSummary);
      drawerSummaryEl.classList.toggle('iat-hidden', !showSummary);
      if (showSummary) {
        drawerSummaryEl.textContent = `📖 导读：${pageSummary}`;
      }
    }
    if (drawerClearPageBtn) {
      drawerClearPageBtn.classList.toggle('iat-hidden', drawerTab !== 'page' || pageVocab.length === 0);
    }

    if (drawerTab === 'review') {
      renderFlashcardReview(dueWords);
      return;
    }

    const sourceList = drawerTab === 'page' ? pageVocab : globalWordbook;
    const q = drawerSearch.trim().toLowerCase();
    const list = q
      ? sourceList.filter(
          (it) =>
            String(it.word || '').toLowerCase().includes(q) ||
            String(it.meaning || '').toLowerCase().includes(q)
        )
      : sourceList;

    drawerListEl.textContent = '';

    if (list.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'iat-drawer-empty';
      if (q) {
        empty.textContent = `没有匹配「${drawerSearch}」的词条`;
      } else if (drawerTab === 'page') {
        empty.innerHTML =
          '阅读本页时，<strong>划选单词点「词」</strong>或按住 <strong>Option / Alt 双击单词</strong>，查过的生词会自动记在这里。';
      } else {
        empty.textContent = '总生词本还是空的，在词条卡片上点 ☆ 即可永久收藏。';
      }
      drawerListEl.appendChild(empty);
      return;
    }

    for (const item of list) {
      const k = wordKey(item.word);
      const starred = isWordStarred(item.word);
      const masked = quizMode && !revealedKeys.has(k);

      const card = document.createElement('div');
      card.className = `iat-vcard${masked ? ' iat-vcard-masked' : ''}`;
      card.dataset.iatWord = k;

      // Top row: word + phonetic + action buttons
      const top = document.createElement('div');
      top.className = 'iat-vcard-top';

      const wordWrap = document.createElement('div');
      wordWrap.className = 'iat-vcard-title-wrap';

      const wordEl = document.createElement('button');
      wordEl.className = 'iat-vcard-word';
      wordEl.textContent = item.word;
      wordEl.title = '点击美式发音';
      wordEl.onclick = () => speakEnglish(item.word, 'en-US');
      wordWrap.appendChild(wordEl);

      const metaLine = document.createElement('div');
      metaLine.className = 'iat-vcard-meta';
      if (item.pos) {
        const pos = document.createElement('span');
        pos.className = 'iat-vcard-pos';
        pos.textContent = item.pos;
        metaLine.appendChild(pos);
      }
      if (item.phonetic) {
        const ph = document.createElement('span');
        ph.className = 'iat-vcard-ph';
        ph.textContent = item.phonetic;
        metaLine.appendChild(ph);
      }
      if (metaLine.childNodes.length > 0) wordWrap.appendChild(metaLine);

      const btns = document.createElement('div');
      btns.className = 'iat-vcard-btns';

      const usBtn = document.createElement('button');
      usBtn.className = 'iat-vcard-icon-btn';
      usBtn.textContent = '🔊';
      usBtn.title = '美式发音';
      usBtn.onclick = () => speakEnglish(item.word, 'en-US');

      const ukBtn = document.createElement('button');
      ukBtn.className = 'iat-vcard-icon-btn';
      ukBtn.textContent = '英';
      ukBtn.title = '英式发音';
      ukBtn.onclick = () => speakEnglish(item.word, 'en-GB');

      const starBtn = document.createElement('button');
      starBtn.className = `iat-vcard-icon-btn${starred ? ' iat-starred' : ''}`;
      starBtn.textContent = starred ? '★' : '☆';
      starBtn.title = starred ? '已永久收藏到总生词本（点击取消）' : '永久收藏到总生词本';
      starBtn.onclick = async () => {
        if (isWordStarred(item.word)) {
          const res = await sendMessage({ type: 'DELETE_WORD', word: item.word });
          if (res?.ok) {
            globalWordbook = res.wordbook || [];
            renderVocabDrawer();
          }
        } else {
          const res = await sendMessage({ type: 'SAVE_WORD', entry: item });
          if (res?.ok) {
            globalWordbook = res.wordbook || [];
            renderVocabDrawer();
            showToast(`已永久收藏「${item.word}」`);
          }
        }
      };

      const delBtn = document.createElement('button');
      delBtn.className = 'iat-vcard-icon-btn iat-vcard-del';
      delBtn.textContent = '✕';
      delBtn.title = drawerTab === 'page' ? '从本页记录移除' : '从全部生词本移除';
      delBtn.onclick = async () => {
        if (drawerTab === 'page') {
          pageVocab = pageVocab.filter((x) => wordKey(x.word) !== k);
          persistPageVocabToSession();
          renderVocabDrawer();
        } else {
          const res = await sendMessage({ type: 'DELETE_WORD', word: item.word });
          if (res?.ok) {
            globalWordbook = res.wordbook || [];
            renderVocabDrawer();
          }
        }
      };

      const locBtn = document.createElement('button');
      locBtn.className = 'iat-vcard-icon-btn';
      locBtn.textContent = '📍';
      locBtn.title = '在当前网页正文中定位';
      locBtn.onclick = () => jumpToWordInPage(item.word);

      btns.appendChild(usBtn);
      btns.appendChild(ukBtn);
      btns.appendChild(locBtn);
      btns.appendChild(starBtn);
      btns.appendChild(delBtn);

      top.appendChild(wordWrap);
      top.appendChild(btns);
      card.appendChild(top);

      // Meaning & memory tip (blur-masked in Quiz Mode until clicked!)
      const detail = document.createElement('div');
      detail.className = `iat-vcard-detail${masked ? ' iat-masked' : ''}`;
      if (masked) {
        detail.title = '点击揭晓中文释义';
        detail.onclick = () => {
          revealedKeys.add(k);
          renderVocabDrawer();
        };
      }

      const meaningEl = document.createElement('div');
      meaningEl.className = 'iat-vcard-meaning';
      meaningEl.textContent = item.meaning || '（无释义）';
      detail.appendChild(meaningEl);

      if (item.memoryTip) {
        const tipEl = document.createElement('div');
        tipEl.className = 'iat-vcard-tip';
        tipEl.textContent = `💡 ${item.memoryTip}`;
        detail.appendChild(tipEl);
      }

      if (masked) {
        const maskHint = document.createElement('div');
        maskHint.className = 'iat-mask-pill';
        maskHint.textContent = '点击揭晓释义';
        detail.appendChild(maskHint);
      }

      card.appendChild(detail);

      // Context sentence (always readable in English — great hint during self-quiz!)
      if (item.contextSentence) {
        const ctxEl = document.createElement('div');
        ctxEl.className = 'iat-vcard-ctx';
        ctxEl.textContent = item.contextSentence;
        ctxEl.title = '点击朗读原句';
        ctxEl.onclick = () => speakEnglish(item.contextSentence, 'en-US');
        card.appendChild(ctxEl);
      }

      drawerListEl.appendChild(card);
    }
  }

  function getDueReviewWords() {
    const now = Date.now();
    return globalWordbook
      .filter((it) => (Number(it.nextReviewAt) || 0) <= now)
      .sort((a, b) => (Number(a.mastery) || 0) - (Number(b.mastery) || 0));
  }

  function renderMasteryDots(mastery) {
    const level = Math.max(0, Math.min(5, Number(mastery) || 0));
    return '●'.repeat(level) + '○'.repeat(5 - level);
  }

  function renderFlashcardReview(dueWords) {
    drawerListEl.textContent = '';

    if (globalWordbook.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'iat-drawer-empty';
      empty.innerHTML =
        '生词本还是空的。<br/>先在「本页」词条上点击 <strong>☆</strong> 永久收藏生词，即可按艾宾浩斯遗忘曲线进行闪卡复习！';
      drawerListEl.appendChild(empty);
      return;
    }

    if (dueWords.length === 0) {
      const doneBox = document.createElement('div');
      doneBox.className = 'iat-review-done';
      const masteredCount = globalWordbook.filter((w) => (Number(w.mastery) || 0) >= 4).length;
      doneBox.innerHTML = `
        <div class="iat-review-emoji">🎉</div>
        <div class="iat-review-done-title">今日待复习生词已清空！</div>
        <div class="iat-review-done-sub">总词库 ${globalWordbook.length} 词 · 已熟练 ${masteredCount} 词 · 本次复习 ${sessionReviewedCount} 词</div>
      `;
      drawerListEl.appendChild(doneBox);
      return;
    }

    const current = dueWords[0];
    const progress = document.createElement('div');
    progress.className = 'iat-review-progress';
    progress.innerHTML = `<span>待复习 <strong>${dueWords.length}</strong> 词 · 已复习 ${sessionReviewedCount} 词</span><span class="iat-mastery-dots" title="熟练度">${renderMasteryDots(current.mastery)}</span>`;
    drawerListEl.appendChild(progress);

    const card = document.createElement('div');
    card.className = 'iat-flashcard';

    const wordEl = document.createElement('div');
    wordEl.className = 'iat-fc-word';
    wordEl.textContent = current.word;
    wordEl.title = '点击朗读';
    wordEl.onclick = () => speakEnglish(current.word, 'en-US');
    card.appendChild(wordEl);

    const meta = document.createElement('div');
    meta.className = 'iat-fc-meta';
    if (current.pos) {
      const pos = document.createElement('span');
      pos.className = 'iat-vcard-pos';
      pos.textContent = current.pos;
      meta.appendChild(pos);
    }
    if (current.phonetic) {
      const ph = document.createElement('span');
      ph.className = 'iat-vcard-ph';
      ph.textContent = current.phonetic;
      meta.appendChild(ph);
    }
    const usBtn = document.createElement('button');
    usBtn.className = 'iat-tts-btn';
    usBtn.textContent = '🔊 美';
    usBtn.onclick = () => speakEnglish(current.word, 'en-US');
    const ukBtn = document.createElement('button');
    ukBtn.className = 'iat-tts-btn';
    ukBtn.textContent = '🔊 英';
    ukBtn.onclick = () => speakEnglish(current.word, 'en-GB');
    meta.appendChild(usBtn);
    meta.appendChild(ukBtn);
    card.appendChild(meta);

    if (current.contextSentence) {
      const ctx = document.createElement('div');
      ctx.className = 'iat-fc-ctx';
      ctx.textContent = current.contextSentence;
      ctx.title = '点击朗读原句';
      ctx.onclick = () => speakEnglish(current.contextSentence, 'en-US');
      card.appendChild(ctx);
    }

    if (!reviewAnswerShown) {
      const revealBtn = document.createElement('button');
      revealBtn.className = 'iat-fc-reveal-btn';
      revealBtn.textContent = '显示中文释义与助记';
      revealBtn.onclick = () => {
        reviewAnswerShown = true;
        renderVocabDrawer();
      };
      card.appendChild(revealBtn);
    } else {
      const ans = document.createElement('div');
      ans.className = 'iat-fc-answer';
      const meaning = document.createElement('div');
      meaning.className = 'iat-fc-meaning';
      meaning.textContent = current.meaning || '（无释义）';
      ans.appendChild(meaning);

      if (current.memoryTip) {
        const tip = document.createElement('div');
        tip.className = 'iat-fc-tip';
        tip.textContent = `💡 ${current.memoryTip}`;
        ans.appendChild(tip);
      }
      if (current.exampleEn) {
        const ex = document.createElement('div');
        ex.className = 'iat-fc-ex';
        ex.textContent = `${current.exampleEn}${current.exampleZh ? `\n${current.exampleZh}` : ''}`;
        ans.appendChild(ex);
      }
      card.appendChild(ans);

      const rateGrid = document.createElement('div');
      rateGrid.className = 'iat-fc-ratings';
      const ratings = [
        { q: 'again', label: '重来', sub: '10分钟', cls: 'iat-rate-again' },
        { q: 'hard', label: '模糊', sub: '1天', cls: 'iat-rate-hard' },
        { q: 'good', label: '认识', sub: '延后', cls: 'iat-rate-good' },
        { q: 'easy', label: '已掌握', sub: '7天+', cls: 'iat-rate-easy' },
      ];
      for (const r of ratings) {
        const b = document.createElement('button');
        b.className = `iat-rate-btn ${r.cls}`;
        b.innerHTML = `<span>${r.label}</span><small>${r.sub}</small>`;
        b.onclick = async () => {
          const resp = await sendMessage({ type: 'REVIEW_WORD', word: current.word, quality: r.q });
          if (resp?.ok) {
            globalWordbook = resp.wordbook || [];
            sessionReviewedCount += 1;
            reviewAnswerShown = false;
            renderVocabDrawer();
          }
        };
        rateGrid.appendChild(b);
      }
      card.appendChild(rateGrid);
    }

    drawerListEl.appendChild(card);
  }

  function formatCsvCell(val) {
    return `"${String(val || '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
  }

  function exportActiveDrawerMarkdown() {
    const list = drawerTab === 'page' ? pageVocab : globalWordbook;
    if (list.length === 0) {
      showToast('当前列表为空，暂无可导出的生词。');
      return;
    }
    const headerLines =
      drawerTab === 'page'
        ? [
            `# ${document.title || '网页阅读生词笔记'}`,
            `> 原文链接：${window.location.href}`,
            pageSummary ? `> 📖 导读：${pageSummary}` : '',
            '',
          ].filter((l) => l !== '')
        : ['# 英语总生词本', ''];

    const body = list.map((it) => {
      const lines = [
        `## ${it.word} ${it.phonetic ? `\`${it.phonetic}\`` : ''} ${it.pos || ''}`.trim(),
        `- **释义**：${it.meaning || ''}`,
      ];
      if (it.memoryTip) lines.push(`- **助记**：${it.memoryTip}`);
      if (it.contextSentence) lines.push(`- **原句**：> ${it.contextSentence}`);
      return lines.join('\n');
    });

    const md = [...headerLines, ...body].join('\n\n');
    navigator.clipboard
      .writeText(md)
      .then(() => showToast(`已复制 ${list.length} 条生词 Markdown 笔记到剪贴板！`))
      .catch(() => showToast('复制失败，请检查浏览器剪贴板权限。', true));
  }

  function exportActiveDrawerAnkiCsv() {
    const list = drawerTab === 'page' ? pageVocab : globalWordbook;
    if (list.length === 0) {
      showToast('当前列表为空，暂无可导出的生词。');
      return;
    }
    const rows = [
      ['Front', 'Back', 'Context', 'Source'].map(formatCsvCell).join(','),
      ...list.map((it) => {
        const front = it.phonetic ? `${it.word} ${it.phonetic}` : it.word;
        const back = [
          it.pos ? `${it.pos} ${it.meaning}` : it.meaning,
          it.memoryTip ? `助记：${it.memoryTip}` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        return [front, back, it.contextSentence || '', it.sourceTitle || document.title || '']
          .map(formatCsvCell)
          .join(',');
      }),
    ];
    const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `vocab-${drawerTab}-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`已导出 ${list.length} 条 Anki CSV 词卡！`);
  }

  function createVocabDrawer() {
    if (drawerEl || !document.body) return;

    // Collapsed edge pill tab
    drawerTabBtn = document.createElement('button');
    drawerTabBtn.className = 'iat-drawer-tab';
    drawerTabBtn.setAttribute('translate', 'no');
    drawerTabBtn.title = '打开右侧生词笔记面板';

    const tabLabel = document.createElement('span');
    tabLabel.className = 'iat-drawer-tab-label';
    tabLabel.textContent = '词';

    drawerTabCountEl = document.createElement('span');
    drawerTabCountEl.className = 'iat-drawer-tab-count';

    drawerTabBtn.appendChild(tabLabel);
    drawerTabBtn.appendChild(drawerTabCountEl);
    drawerTabBtn.onclick = () => setDrawerOpen(true, true);

    // Expanded floating drawer
    drawerEl = document.createElement('aside');
    drawerEl.className = 'iat-drawer';
    drawerEl.setAttribute('translate', 'no');

    const header = document.createElement('div');
    header.className = 'iat-drawer-header';

    const title = document.createElement('div');
    title.className = 'iat-drawer-title';
    title.textContent = '生词笔记';

    const headerBtns = document.createElement('div');
    headerBtns.className = 'iat-drawer-hbtns';

    drawerQuizBtn = document.createElement('button');
    drawerQuizBtn.className = 'iat-drawer-chip-btn';
    drawerQuizBtn.textContent = '🙈 遮挡自测';
    drawerQuizBtn.onclick = () => {
      quizMode = !quizMode;
      revealedKeys.clear();
      renderVocabDrawer();
    };

    drawerResetQuizBtn = document.createElement('button');
    drawerResetQuizBtn.className = 'iat-drawer-chip-btn iat-hidden';
    drawerResetQuizBtn.textContent = '↺ 重遮';
    drawerResetQuizBtn.title = '重新遮挡全部释义';
    drawerResetQuizBtn.onclick = () => {
      revealedKeys.clear();
      renderVocabDrawer();
    };

    drawerHighlightBtn = document.createElement('button');
    drawerHighlightBtn.className = 'iat-drawer-chip-btn';
    drawerHighlightBtn.textContent = '🖍';
    drawerHighlightBtn.title = '开关网页正文生词高亮';
    drawerHighlightBtn.onclick = async () => {
      const next = settings.highlightVocab === false;
      const resp = await sendMessage({ type: 'SAVE_SETTINGS', settings: { highlightVocab: next } });
      if (resp?.ok) {
        settings = resp.settings;
        renderVocabDrawer();
        applyVocabHighlights();
        showToast(next ? '已开启正文生词高亮' : '已关闭正文生词高亮');
      }
    };

    const collapseBtn = document.createElement('button');
    collapseBtn.className = 'iat-drawer-close-btn';
    collapseBtn.textContent = '✕';
    collapseBtn.title = '收起侧边面板';
    collapseBtn.onclick = () => setDrawerOpen(false, true);

    headerBtns.appendChild(drawerHighlightBtn);
    headerBtns.appendChild(drawerQuizBtn);
    headerBtns.appendChild(drawerResetQuizBtn);
    headerBtns.appendChild(collapseBtn);
    header.appendChild(title);
    header.appendChild(headerBtns);

    // Segmented tabs: Page vs All vs Spaced-Repetition Review
    const tabs = document.createElement('div');
    tabs.className = 'iat-drawer-tabs';

    drawerPageTabBtn = document.createElement('button');
    drawerPageTabBtn.className = 'iat-drawer-seg iat-active';
    drawerPageTabBtn.onclick = () => {
      drawerTab = 'page';
      renderVocabDrawer();
    };

    drawerAllTabBtn = document.createElement('button');
    drawerAllTabBtn.className = 'iat-drawer-seg';
    drawerAllTabBtn.onclick = () => {
      drawerTab = 'all';
      renderVocabDrawer();
    };

    drawerReviewTabBtn = document.createElement('button');
    drawerReviewTabBtn.className = 'iat-drawer-seg';
    drawerReviewTabBtn.onclick = () => {
      drawerTab = 'review';
      reviewAnswerShown = false;
      renderVocabDrawer();
    };

    tabs.appendChild(drawerPageTabBtn);
    tabs.appendChild(drawerAllTabBtn);
    tabs.appendChild(drawerReviewTabBtn);

    // Search filter + AI pre-extract bar
    const searchWrap = document.createElement('div');
    searchWrap.className = 'iat-drawer-search-wrap';
    drawerSearchInput = document.createElement('input');
    drawerSearchInput.type = 'text';
    drawerSearchInput.className = 'iat-drawer-search';
    drawerSearchInput.placeholder = '搜索生词或释义…';
    drawerSearchInput.addEventListener('input', (e) => {
      drawerSearch = e.target.value;
      renderVocabDrawer();
    });

    drawerExtractBtn = document.createElement('button');
    drawerExtractBtn.className = 'iat-drawer-extract-btn';
    drawerExtractBtn.textContent = '✨ AI 挑词';
    drawerExtractBtn.title = '让本地 AI 自动精读当前文章，提炼导读与 10 个核心生词';
    drawerExtractBtn.onclick = () => runAiVocabExtraction();

    searchWrap.appendChild(drawerSearchInput);
    searchWrap.appendChild(drawerExtractBtn);

    // Article TL;DR summary box
    drawerSummaryEl = document.createElement('div');
    drawerSummaryEl.className = 'iat-drawer-summary iat-hidden';

    // Scrollable word list
    drawerListEl = document.createElement('div');
    drawerListEl.className = 'iat-drawer-list';

    // Sticky Footer Export Bar (v1.8.0)
    const footer = document.createElement('div');
    footer.className = 'iat-drawer-footer';

    const mdBtn = document.createElement('button');
    mdBtn.className = 'iat-drawer-foot-btn';
    mdBtn.textContent = '📋 复制 MD';
    mdBtn.title = '复制当前列表的 Markdown 阅读生词笔记';
    mdBtn.onclick = () => exportActiveDrawerMarkdown();

    const csvBtn = document.createElement('button');
    csvBtn.className = 'iat-drawer-foot-btn';
    csvBtn.textContent = '⬇ Anki CSV';
    csvBtn.title = '导出当前列表为 Anki CSV 词卡';
    csvBtn.onclick = () => exportActiveDrawerAnkiCsv();

    drawerClearPageBtn = document.createElement('button');
    drawerClearPageBtn.className = 'iat-drawer-foot-btn iat-foot-danger iat-hidden';
    drawerClearPageBtn.textContent = '清空本页';
    drawerClearPageBtn.onclick = () => {
      pageVocab = [];
      pageSummary = '';
      try {
        sessionStorage.removeItem(PAGE_VOCAB_STORAGE_KEY);
        sessionStorage.removeItem(PAGE_SUMMARY_STORAGE_KEY);
      } catch {}
      renderVocabDrawer();
      scheduleVocabHighlight();
      showToast('已清空本页临时生词记录');
    };

    footer.appendChild(mdBtn);
    footer.appendChild(csvBtn);
    footer.appendChild(drawerClearPageBtn);

    drawerEl.appendChild(header);
    drawerEl.appendChild(tabs);
    drawerEl.appendChild(searchWrap);
    drawerEl.appendChild(drawerSummaryEl);
    drawerEl.appendChild(drawerListEl);
    drawerEl.appendChild(footer);

    document.body.appendChild(drawerTabBtn);
    document.body.appendChild(drawerEl);

    syncVocabDrawerVisibility();
    renderVocabDrawer();
  }

  // -------------------------------------------------------------------------
  // Input Box Triple-Space Chinese -> English Translation
  // -------------------------------------------------------------------------

  let spaceTimestamps = [];
  let isTranslatingInput = false;

  function isEditableInputTarget(el) {
    if (!el || el.nodeType !== Node.ELEMENT_NODE) return false;
    if (el.tagName === 'TEXTAREA') return !el.readOnly && !el.disabled;
    if (el.tagName === 'INPUT') {
      const t = (el.type || 'text').toLowerCase();
      return ['text', 'search', 'email', 'url', ''].includes(t) && !el.readOnly && !el.disabled;
    }
    return Boolean(el.isContentEditable);
  }

  function getEditableText(el) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      return el.value || '';
    }
    return el.innerText || el.textContent || '';
  }

  function setEditableText(el, nextValue) {
    if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
      // Use native value setter so React/Vue controlled inputs receive updates
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(el, nextValue);
      else el.value = nextValue;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    } else if (el.isContentEditable) {
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      if (!document.execCommand('insertText', false, nextValue)) {
        el.textContent = nextValue;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }
  }

  async function translateInputToEnglish(el) {
    if (isTranslatingInput) return;
    const raw = getEditableText(el);
    const cleaned = raw.replace(/\s{1,4}$/, '').trim();
    if (!cleaned || cleaned.length > 2000) return;
    // Only trigger when input contains Chinese characters
    if (!/[\u4e00-\u9fff]/.test(cleaned)) return;

    isTranslatingInput = true;
    showToast('正在将输入框中文翻译为英文…');
    try {
      const resp = await sendMessage({
        type: 'TRANSLATE_SINGLE',
        text: cleaned,
        targetLang: 'English',
        contextTitle: document.title || '',
      });
      if (!resp.ok) {
        maybeShowErrorToast(resp.error || '输入框翻译失败', resp.code);
        return;
      }
      if (resp.text && el.isConnected) {
        setEditableText(el, resp.text);
        showToast('已替换为英文译文');
      }
    } finally {
      isTranslatingInput = false;
    }
  }

  document.addEventListener(
    'keyup',
    (e) => {
      if (!settings.tripleSpaceTranslate || isDomainBlocked()) return;
      if (e.key !== ' ' || e.ctrlKey || e.metaKey || e.altKey) {
        spaceTimestamps = [];
        return;
      }
      const target = e.target;
      if (!isEditableInputTarget(target)) {
        spaceTimestamps = [];
        return;
      }
      const now = Date.now();
      spaceTimestamps.push(now);
      spaceTimestamps = spaceTimestamps.filter((t) => now - t <= 800);
      if (spaceTimestamps.length >= 3) {
        spaceTimestamps = [];
        translateInputToEnglish(target);
      }
    },
    true
  );

  // -------------------------------------------------------------------------
  // Multi-Platform Video Bilingual Captions Overlay (Japanese / English / etc.)
  // Supports YouTube, Bilibili, Netflix, Niconico, Coursera, Vimeo & HTML5 <track>
  // -------------------------------------------------------------------------

  const videoCaptionCache = new Map();
  let videoCaptionObserver = null;
  let videoCaptionDebounce = null;
  let videoLastSourceText = '';
  let videoPrevContextLines = [];
  let videoDetectedLang = ''; // 'ja' | 'en' | 'ko' | ''
  let videoLastUrl = window.location.href;
  let videoOverlayEl = null;
  const boundTextTracks = new WeakSet();

  const PLATFORM_CAPTION_RULES = [
    {
      host: /(^|\.)youtube\.com$/i,
      player: '#movie_player, .html5-video-player',
      caption: '.ytp-caption-window-container .ytp-caption-segment',
    },
    {
      host: /(^|\.)bilibili\.com$/i,
      player: '.bpx-player-video-area, .bilibili-player-video-wrap',
      caption: '.bpx-player-subtitle-panel-text, .bilibili-player-video-subtitle .subtitle-item-text',
    },
    {
      host: /(^|\.)netflix\.com$/i,
      player: '.watch-video--player-view, .NFPlayer',
      caption: '.player-timedtext-text-container',
    },
    {
      host: /(^|\.)nicovideo\.jp$/i,
      player: '.VideoContainer, .MainVideoPlayer',
      caption: '.CaptionContainer, [class*="Subtitle"]',
    },
    {
      host: /(^|\.)(coursera\.org|udemy\.com|vimeo\.com|edx\.org|twitch\.tv)$/i,
      player: '.vjs-tech, .vp-video-wrapper, [data-purpose="video-display"], .video-player__container',
      caption: '.vjs-text-track-cue, .vp-captions, [data-purpose="captions-cue-text"]',
    },
  ];

  function getActiveVideoPlatformRule() {
    const host = window.location.hostname;
    return PLATFORM_CAPTION_RULES.find((r) => r.host.test(host)) || null;
  }

  function removeVideoOverlay() {
    if (videoOverlayEl) {
      videoOverlayEl.remove();
      videoOverlayEl = null;
    }
  }

  function resetVideoCaptionSession() {
    videoLastSourceText = '';
    videoPrevContextLines = [];
    videoDetectedLang = '';
    videoLastUrl = window.location.href;
    if (videoOverlayEl) videoOverlayEl.classList.add('iat-hidden');
  }

  function findVideoOverlayHost(preferredEl = null) {
    if (preferredEl && preferredEl.isConnected) return preferredEl;
    const rule = getActiveVideoPlatformRule();
    if (rule) {
      const player = document.querySelector(rule.player);
      if (player) return player;
    }
    const video = document.querySelector('video');
    if (video?.parentElement) {
      const cs = window.getComputedStyle(video.parentElement);
      if (cs.position === 'static') {
        video.parentElement.style.position = 'relative';
      }
      return video.parentElement;
    }
    return null;
  }

  function ensureVideoOverlay(preferredHost = null) {
    const host = findVideoOverlayHost(preferredHost);
    if (!host) return null;
    if (videoOverlayEl && videoOverlayEl.isConnected && videoOverlayEl.parentElement === host) {
      return videoOverlayEl;
    }
    removeVideoOverlay();
    const div = document.createElement('div');
    div.className = 'iat-yt-caption iat-hidden';
    div.setAttribute('translate', 'no');
    host.appendChild(div);
    videoOverlayEl = div;
    return div;
  }

  function detectCaptionLanguage(text) {
    const configured = settings.subtitleSourceLang || 'auto';
    if (configured === 'ja') return { lang: 'ja', label: '日语（视频口语字幕）' };
    if (configured === 'en') return { lang: 'en', label: '英语（视频字幕）' };
    if (configured === 'ko') return { lang: 'ko', label: '韩语（视频字幕）' };

    if (/[\u3040-\u30ff]/.test(text)) {
      videoDetectedLang = 'ja';
      return { lang: 'ja', label: '日语（视频口语字幕）' };
    }
    if (/[\uac00-\ud7af]/.test(text)) {
      videoDetectedLang = 'ko';
      return { lang: 'ko', label: '韩语（视频字幕）' };
    }
    if (/[A-Za-z]{2,}/.test(text)) {
      if (!videoDetectedLang) videoDetectedLang = 'en';
      return { lang: 'en', label: '英语（视频字幕）' };
    }
    // If previous cues on this video were Japanese, short pure-Kanji lines (e.g. 大丈夫 / 了解 / 本当)
    // should still be translated as Japanese!
    if (videoDetectedLang === 'ja' && /[\u4e00-\u9fff]/.test(text)) {
      return { lang: 'ja', label: '日语（视频口语字幕）' };
    }
    return { lang: '', label: 'auto' };
  }

  function shouldTranslateCaptionLine(raw) {
    const text = String(raw || '').trim();
    if (!text || text.length < 1 || text.length > 350) return false;
    if (/^[\d\s.,:%+\-–—/()[\]{}♪♫★☆!?\u3000]+$/.test(text)) return false;

    const configured = settings.subtitleSourceLang || 'auto';
    if (configured === 'ja') {
      return /[\u3040-\u30ff\u4e00-\u9fffA-Za-z]/.test(text);
    }
    if (configured === 'ko') {
      return /[\uac00-\ud7af\u4e00-\u9fffA-Za-z]/.test(text);
    }
    if (configured === 'en') {
      return /[A-Za-z]{2,}/.test(text);
    }

    // Auto mode: Japanese Kana, Korean Hangul, Japanese session Kanji, or English/foreign text
    if (/[\u3040-\u30ff\uac00-\ud7af]/.test(text)) return true;
    if (videoDetectedLang === 'ja' && /[\u4e00-\u9fff]/.test(text)) return true;
    return isEnglishSelection(text) || shouldTranslateText(text);
  }

  async function translateAndRenderVideoCaption(rawText, preferredHost = null) {
    if (settings.youtubeCaptions === false || isDomainBlocked()) {
      removeVideoOverlay();
      return;
    }

    if (window.location.href !== videoLastUrl) {
      resetVideoCaptionSession();
    }

    const raw = String(rawText || '').replace(/\s+/g, ' ').trim();
    if (!raw) {
      if (videoOverlayEl) videoOverlayEl.classList.add('iat-hidden');
      videoLastSourceText = '';
      return;
    }

    if (raw === videoLastSourceText) return;
    if (!shouldTranslateCaptionLine(raw)) return;

    const { lang, label } = detectCaptionLanguage(raw);
    videoLastSourceText = raw;

    const overlay = ensureVideoOverlay(preferredHost);
    if (!overlay) return;

    const cacheKey = `${lang || 'auto'}|${raw}`;
    if (videoCaptionCache.has(cacheKey)) {
      overlay.textContent = videoCaptionCache.get(cacheKey);
      overlay.classList.remove('iat-hidden');
      return;
    }

    const reqText = raw;
    const prevContext = videoPrevContextLines.slice(-2).join(' / ');
    const resp = await sendMessage({
      type: 'TRANSLATE_SINGLE',
      text: reqText,
      sourceLang: label,
      style: 'subtitle',
      prevContext,
      contextTitle: document.title || '',
    });

    if (resp?.ok && resp.text) {
      videoCaptionCache.set(cacheKey, resp.text);
      if (videoCaptionCache.size > 500) {
        const firstKey = videoCaptionCache.keys().next().value;
        videoCaptionCache.delete(firstKey);
      }
      videoPrevContextLines.push(`${reqText} -> ${resp.text}`);
      if (videoPrevContextLines.length > 4) videoPrevContextLines.shift();

      if (videoLastSourceText === reqText && overlay.isConnected) {
        overlay.textContent = resp.text;
        overlay.classList.remove('iat-hidden');
      }
    }
  }

  function syncDomVideoCaption() {
    const rule = getActiveVideoPlatformRule();
    if (rule) {
      const segs = document.querySelectorAll(rule.caption);
      const raw = Array.from(segs)
        .map((s) => (s.textContent || '').trim())
        .filter(Boolean)
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim();
      if (raw) {
        translateAndRenderVideoCaption(raw);
        return;
      }
    }

    // Universal fallback heuristic for ANY video player (DPlayer, ArtPlayer, Video.js, Plyr, JWPlayer, anime/drama iframes)
    const videos = document.querySelectorAll('video');
    if (videos.length === 0) return;

    const UNIVERSAL_CAPTION_SELECTOR = [
      '.vjs-text-track-cue',
      '.art-subtitle',
      '.dplayer-subtitle',
      '.jw-captions',
      '.plyr__captions',
      '[class*="subtitle" i]',
      '[class*="caption" i]',
      '[data-testid*="caption" i]',
    ].join(',');

    for (const video of videos) {
      const container =
        video.closest('[class*="player" i], [id*="player" i], [class*="video" i]') ||
        video.parentElement?.parentElement ||
        video.parentElement;
      if (!container) continue;

      const nodes = container.querySelectorAll(UNIVERSAL_CAPTION_SELECTOR);
      const lines = [];
      for (const el of nodes) {
        if (el.closest('.iat-yt-caption, .iat-live-bar, .iat-drawer, .iat-popover, .iat-fab')) continue;
        if (el.children.length > 4) continue;
        const cs = window.getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0') continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (txt && txt.length <= 220 && !lines.includes(txt)) {
          lines.push(txt);
        }
      }
      if (lines.length > 0) {
        translateAndRenderVideoCaption(lines.join(' '), container);
        return;
      }
    }
  }

  const boundVideoElements = new WeakSet();

  function bindHtml5VideoTextTracks() {
    document.querySelectorAll('video').forEach((video) => {
      const tracks = video.textTracks;
      if (!tracks) return;

      const attachTrack = (track) => {
        if (!track || boundTextTracks.has(track)) return;
        boundTextTracks.add(track);
        const langAttr = String(track.language || '').toLowerCase();
        if (langAttr.startsWith('ja') && !videoDetectedLang) {
          videoDetectedLang = 'ja';
        } else if (langAttr.startsWith('ko') && !videoDetectedLang) {
          videoDetectedLang = 'ko';
        }
        track.addEventListener('cuechange', () => {
          if (settings.youtubeCaptions === false || isDomainBlocked()) return;
          if (track.mode !== 'showing') return;
          const active = track.activeCues;
          if (!active || active.length === 0) {
            if (videoOverlayEl) videoOverlayEl.classList.add('iat-hidden');
            videoLastSourceText = '';
            return;
          }
          const cueText = Array.from(active)
            .map((c) => String(c.text || '').replace(/<[^>]+>/g, '').trim())
            .filter(Boolean)
            .join(' ');
          if (langAttr.startsWith('ja')) videoDetectedLang = 'ja';
          translateAndRenderVideoCaption(cueText, video.parentElement);
        });
      };

      for (let i = 0; i < tracks.length; i++) {
        attachTrack(tracks[i]);
      }

      if (!boundVideoElements.has(video)) {
        boundVideoElements.add(video);
        tracks.addEventListener?.('addtrack', (ev) => attachTrack(ev.track));
      }
    });
  }

  function setupVideoBilingualCaptions() {
    if (videoCaptionObserver) return;

    bindHtml5VideoTextTracks();

    if (/(^|\.)youtube\.com$/i.test(window.location.hostname)) {
      window.addEventListener('yt-navigate-finish', () => resetVideoCaptionSession());
    }

    videoCaptionObserver = new MutationObserver(() => {
      if (settings.youtubeCaptions === false || isDomainBlocked()) {
        removeVideoOverlay();
        return;
      }
      if (videoCaptionDebounce) clearTimeout(videoCaptionDebounce);
      videoCaptionDebounce = setTimeout(() => {
        videoCaptionDebounce = null;
        bindHtml5VideoTextTracks();
        syncDomVideoCaption();
      }, 240);
    });

    videoCaptionObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  // -------------------------------------------------------------------------
  // Live Audio Speech-to-Subtitle Bilingual Overlay (v2.0.0 — Raw No-Sub Videos)
  // -------------------------------------------------------------------------

  let liveBarEl = null;
  let liveOrigEl = null;
  let liveTransEl = null;
  let livePillEl = null;
  let liveFadeTimer = null;

  function removeLiveAsrOverlay() {
    if (liveFadeTimer) {
      clearTimeout(liveFadeTimer);
      liveFadeTimer = null;
    }
    if (liveBarEl) {
      liveBarEl.remove();
      liveBarEl = null;
      liveOrigEl = null;
      liveTransEl = null;
    }
    if (livePillEl) {
      livePillEl.remove();
      livePillEl = null;
    }
  }

  function applyLiveCaptionStyle() {
    if (!liveBarEl) return;
    const scale = Math.max(0.75, Math.min(1.6, Number(settings.liveCaptionScale) || 1));
    const bottom = Math.max(16, Math.min(260, Number(settings.liveCaptionBottom) || 52));
    liveBarEl.style.setProperty('--iat-live-scale', String(scale));
    liveBarEl.style.bottom = `${bottom}px`;
  }

  function ensureLiveAsrOverlay(sourceLang = 'ja') {
    const mountRoot = document.fullscreenElement || document.body;
    if (!mountRoot) return;

    if (!liveBarEl || !liveBarEl.isConnected || liveBarEl.parentElement !== mountRoot) {
      if (liveBarEl) liveBarEl.remove();
      liveBarEl = document.createElement('div');
      liveBarEl.className = 'iat-live-bar iat-hidden';
      liveBarEl.setAttribute('translate', 'no');

      liveOrigEl = document.createElement('div');
      liveOrigEl.className = 'iat-live-orig';
      liveTransEl = document.createElement('div');
      liveTransEl.className = 'iat-live-trans';

      liveBarEl.appendChild(liveOrigEl);
      liveBarEl.appendChild(liveTransEl);
      mountRoot.appendChild(liveBarEl);
    }
    applyLiveCaptionStyle();

    if (!livePillEl || !livePillEl.isConnected || livePillEl.parentElement !== mountRoot) {
      if (livePillEl) livePillEl.remove();
      livePillEl = document.createElement('div');
      livePillEl.className = 'iat-live-pill';
      livePillEl.setAttribute('translate', 'no');

      const langName = sourceLang === 'ja' ? '日语' : sourceLang === 'ko' ? '韩语' : sourceLang === 'en' ? '英语' : '多语';
      const label = document.createElement('span');
      label.innerHTML = `<span class="iat-live-dot"></span> ${langName}实时听译`;

      const adjustSetting = async (partial) => {
        const resp = await sendMessage({ type: 'SAVE_SETTINGS', settings: partial });
        if (resp?.ok) {
          settings = resp.settings;
          applyLiveCaptionStyle();
        }
      };

      const smallerBtn = document.createElement('button');
      smallerBtn.className = 'iat-live-ctrl';
      smallerBtn.textContent = 'A-';
      smallerBtn.title = '缩小字幕';
      smallerBtn.onclick = () =>
        adjustSetting({ liveCaptionScale: Math.max(0.75, Number(((settings.liveCaptionScale || 1) - 0.1).toFixed(2))) });

      const biggerBtn = document.createElement('button');
      biggerBtn.className = 'iat-live-ctrl';
      biggerBtn.textContent = 'A+';
      biggerBtn.title = '放大字幕';
      biggerBtn.onclick = () =>
        adjustSetting({ liveCaptionScale: Math.min(1.6, Number(((settings.liveCaptionScale || 1) + 0.1).toFixed(2))) });

      const upBtn = document.createElement('button');
      upBtn.className = 'iat-live-ctrl';
      upBtn.textContent = '↑';
      upBtn.title = '上移字幕位置';
      upBtn.onclick = () =>
        adjustSetting({ liveCaptionBottom: Math.min(260, (Number(settings.liveCaptionBottom) || 52) + 20) });

      const downBtn = document.createElement('button');
      downBtn.className = 'iat-live-ctrl';
      downBtn.textContent = '↓';
      downBtn.title = '下移字幕位置';
      downBtn.onclick = () =>
        adjustSetting({ liveCaptionBottom: Math.max(16, (Number(settings.liveCaptionBottom) || 52) - 20) });

      const stopBtn = document.createElement('button');
      stopBtn.className = 'iat-live-stop';
      stopBtn.textContent = '停止';
      stopBtn.onclick = () => sendMessage({ type: 'STOP_LIVE_ASR' });

      livePillEl.appendChild(label);
      livePillEl.appendChild(smallerBtn);
      livePillEl.appendChild(biggerBtn);
      livePillEl.appendChild(upBtn);
      livePillEl.appendChild(downBtn);
      livePillEl.appendChild(stopBtn);
      mountRoot.appendChild(livePillEl);
    }
  }

  function renderLiveAsrCaption(original, translated, interim = false) {
    ensureLiveAsrOverlay();
    if (!liveBarEl || !liveOrigEl || !liveTransEl) return;
    liveOrigEl.textContent = original || '';
    if (interim && !translated) {
      liveTransEl.textContent = '译文生成中…';
      liveTransEl.classList.add('iat-live-interim');
    } else {
      liveTransEl.textContent = translated || '';
      liveTransEl.classList.remove('iat-live-interim');
    }
    liveBarEl.classList.remove('iat-hidden');

    if (liveFadeTimer) clearTimeout(liveFadeTimer);
    liveFadeTimer = setTimeout(() => {
      if (liveBarEl) liveBarEl.classList.add('iat-hidden');
    }, 8000);
  }

  document.addEventListener('fullscreenchange', () => {
    if (livePillEl) {
      ensureLiveAsrOverlay();
    }
  });

  // -------------------------------------------------------------------------
  // Floating Action Button (FAB)
  // -------------------------------------------------------------------------

  function createFloatingButton() {
    if (fabRoot || !document.body) return;

    fabRoot = document.createElement('div');
    fabRoot.className = 'iat-fab';
    fabRoot.setAttribute('translate', 'no');

    const menu = document.createElement('div');
    menu.className = 'iat-fab-menu';

    const modeBtn = document.createElement('button');
    modeBtn.className = 'iat-fab-menu-btn';
    modeBtn.textContent = '切换 双语 / 仅译文';
    modeBtn.onclick = async () => {
      const nextMode = settings.displayMode === 'bilingual' ? 'translationOnly' : 'bilingual';
      const resp = await sendMessage({ type: 'SAVE_SETTINGS', settings: { displayMode: nextMode } });
      if (resp.ok) {
        settings = resp.settings;
        applyVisualAttributes();
        showToast(nextMode === 'bilingual' ? '已切换：双语对照模式' : '已切换：仅译文模式');
      }
    };

    const retryBtn = document.createElement('button');
    retryBtn.className = 'iat-fab-menu-btn';
    retryBtn.textContent = '重新扫描并翻译';
    retryBtn.onclick = () => retranslatePage();

    const hideBtn = document.createElement('button');
    hideBtn.className = 'iat-fab-menu-btn';
    hideBtn.textContent = '本次隐藏悬浮球';
    hideBtn.onclick = () => fabRoot.classList.add('iat-hidden');

    menu.appendChild(modeBtn);
    menu.appendChild(retryBtn);
    menu.appendChild(hideBtn);

    fabMainBtn = document.createElement('button');
    fabMainBtn.className = 'iat-fab-main';
    fabMainBtn.title = '点击开启/关闭沉浸翻译 (Alt+T) · 可上下拖拽';

    const badge = document.createElement('span');
    badge.className = 'iat-fab-badge';
    badge.textContent = '译';

    fabStatusEl = document.createElement('span');
    fabStatusEl.className = 'iat-fab-status';

    fabMainBtn.appendChild(badge);
    fabMainBtn.appendChild(fabStatusEl);

    // Vertical drag + click detection
    let dragging = false;
    let dragged = false;
    let startY = 0;
    let startTop = 0;

    fabMainBtn.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      dragging = true;
      dragged = false;
      startY = e.clientY;
      startTop = fabRoot.getBoundingClientRect().top;
      e.preventDefault();
    });

    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const dy = e.clientY - startY;
      if (Math.abs(dy) > 4) dragged = true;
      if (dragged) {
        const nextTop = Math.min(window.innerHeight - 60, Math.max(20, startTop + dy));
        fabRoot.style.top = `${nextTop}px`;
      }
    });

    window.addEventListener('mouseup', () => {
      if (!dragging) return;
      dragging = false;
    });

    fabMainBtn.addEventListener('click', (e) => {
      if (dragged) {
        dragged = false;
        e.preventDefault();
        return;
      }
      togglePageTranslation();
    });

    fabRoot.appendChild(menu);
    fabRoot.appendChild(fabMainBtn);
    document.body.appendChild(fabRoot);
    syncFloatingButtonVisibility();
  }

  function syncFloatingButtonVisibility() {
    if (!fabRoot) return;
    fabRoot.classList.toggle('iat-hidden', !settings.showFloatingButton || isDomainBlocked());
  }

  function applyVisualAttributes() {
    document.documentElement.setAttribute('data-iat-theme', settings.theme || 'border');
    document.documentElement.setAttribute('data-iat-display', settings.displayMode || 'bilingual');
  }

  // -------------------------------------------------------------------------
  // Message Listener (from Popup & Background)
  // -------------------------------------------------------------------------

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg?.type) return;

    switch (msg.type) {
      case 'TOGGLE_TRANSLATE':
        togglePageTranslation();
        sendResponse({ ok: true, isTranslating: isTranslatingPage });
        break;

      case 'START_TRANSLATE':
        startPageTranslation();
        sendResponse({ ok: true, isTranslating: isTranslatingPage });
        break;

      case 'STOP_TRANSLATE':
        stopPageTranslation();
        sendResponse({ ok: true, isTranslating: isTranslatingPage });
        break;

      case 'TOGGLE_DISPLAY_MODE': {
        const nextMode = settings.displayMode === 'bilingual' ? 'translationOnly' : 'bilingual';
        sendMessage({ type: 'SAVE_SETTINGS', settings: { displayMode: nextMode } }).then((resp) => {
          if (resp?.ok) {
            settings = resp.settings;
            applyVisualAttributes();
            showToast(nextMode === 'bilingual' ? '已切换：双语对照模式' : '已切换：仅看译文模式');
          }
        });
        sendResponse({ ok: true, displayMode: nextMode });
        break;
      }

      case 'RETRANSLATE':
        retranslatePage();
        sendResponse({ ok: true, isTranslating: isTranslatingPage });
        break;

      case 'GET_PAGE_STATE':
        sendResponse({
          ok: true,
          isTranslating: isTranslatingPage,
          hostname: window.location.hostname,
          translatedCount: Array.from(trackedBlocks.values()).filter((i) => i.status === 'done').length,
          totalCount: trackedBlocks.size,
        });
        break;

      case 'TRANSLATE_SELECTION_TEXT': {
        const sel = window.getSelection();
        const ctx = extractSelectionContext(sel);
        openSelectionPopover(msg.text || sel?.toString() || '', window.innerWidth / 2 - 200, 110, ctx);
        sendResponse({ ok: true });
        break;
      }

      case 'LIVE_ASR_STATE': {
        if (IS_TOP_FRAME) {
          if (msg.active) {
            ensureLiveAsrOverlay(msg.sourceLang || 'ja');
            showToast('🎙 已开启实时语音听译（视频播放后约 3 秒开始出双语字幕）');
          } else {
            removeLiveAsrOverlay();
          }
        }
        sendResponse({ ok: true });
        break;
      }

      case 'LIVE_CAPTION_UPDATE': {
        if (IS_TOP_FRAME) {
          renderLiveAsrCaption(msg.original, msg.translated, Boolean(msg.interim));
        }
        sendResponse({ ok: true });
        break;
      }

      case 'LIVE_ASR_ERROR': {
        if (IS_TOP_FRAME) {
          maybeShowErrorToast(msg.error || '实时语音听译失败', msg.code);
        }
        sendResponse({ ok: true });
        break;
      }

      case 'WORDBOOK_UPDATED': {
        if (Array.isArray(msg.wordbook)) {
          globalWordbook = msg.wordbook;
          renderVocabDrawer();
          scheduleVocabHighlight();
        }
        sendResponse({ ok: true });
        break;
      }

      case 'SETTINGS_UPDATED': {
        const prevStyle = settings.style;
        const prevModel = settings.model;
        settings = { ...settings, ...(msg.settings || {}) };
        applyVisualAttributes();
        syncFloatingButtonVisibility();
        syncVocabDrawerVisibility();
        // If translation style or model changed while actively translating, offer smooth notice
        if (isTranslatingPage && (prevStyle !== settings.style || prevModel !== settings.model)) {
          showToast('翻译风格/模型已更新，点击「重新翻译」可应用到已译段落。');
        }
        sendResponse({ ok: true });
        break;
      }

      default:
        break;
    }
  });

  // -------------------------------------------------------------------------
  // Init
  // -------------------------------------------------------------------------

  async function init() {
    const resp = await sendMessage({ type: 'GET_SETTINGS' });
    if (resp?.ok && resp.settings) {
      settings = { ...settings, ...resp.settings };
    }
    applyVisualAttributes();
    setupVideoBilingualCaptions();

    if (!IS_TOP_FRAME) return;

    loadPageVocabFromSession();
    const wbResp = await sendMessage({ type: 'GET_WORDBOOK' });
    if (wbResp?.ok && Array.isArray(wbResp.wordbook)) {
      globalWordbook = wbResp.wordbook;
    }
    createFloatingButton();
    createVocabDrawer();
    scheduleVocabHighlight();

    // Auto-translate if current domain is in user's autoDomains list and not blocked
    const host = window.location.hostname;
    if (host && !isDomainBlocked() && Array.isArray(settings.autoDomains) && settings.autoDomains.includes(host)) {
      setTimeout(() => startPageTranslation(), 400);
    }
  }

  init();
})();
