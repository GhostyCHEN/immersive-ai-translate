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

  // -------------------------------------------------------------------------
  // State & Configuration
  // -------------------------------------------------------------------------

  const IGNORED_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'OBJECT', 'EMBED',
    'SVG', 'MATH', 'CANVAS', 'VIDEO', 'AUDIO', 'IMG', 'PICTURE', 'SOURCE',
    'CODE', 'PRE', 'KBD', 'SAMP', 'VAR',
    'INPUT', 'TEXTAREA', 'SELECT', 'OPTION', 'BUTTON', 'LABEL',
    'NAV', 'FOOTER', 'ASIDE', 'FORM',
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
  ].join(',');

  let settings = {
    serverUrl: 'http://127.0.0.1:17865',
    displayMode: 'bilingual',
    style: 'natural',
    theme: 'border',
    model: 'auto-fast',
    effort: 'low',
    showFloatingButton: true,
    hoverTranslate: true,
    selectionTranslate: true,
    studyMode: true,
    tripleSpaceTranslate: true,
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
        chrome.runtime.sendMessage(payload, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message, code: 'RUNTIME_ERROR' });
            return;
          }
          resolve(resp || { ok: false, error: '空响应' });
        });
      } catch (err) {
        resolve({ ok: false, error: err.message || '扩展通信失败', code: 'RUNTIME_ERROR' });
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
      el.classList?.contains('iat-toast')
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

    // 2. Check direct/nested layout container divs (React/Tailwind apps using nested <div>s)
    for (const child of el.children) {
      if (isIgnoredElement(child)) continue;
      if (child.tagName === 'DIV' || child.tagName === 'SECTION' || child.tagName === 'ARTICLE' || child.tagName === 'MAIN' || child.tagName === 'HEADER') {
        const display = window.getComputedStyle(child).display;
        if (display === 'block' || display === 'flex' || display === 'grid' || display === 'list-item' || display === 'table') {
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

    if (LEAF_CONTAINER_TAGS.has(tag)) {
      if (tag === 'SPAN') {
        // Only treat block-level spans as standalone blocks
        const display = window.getComputedStyle(el).display;
        if (display === 'inline') return false;
      }
      // Never pick any container that wraps semantic blocks or layout child divs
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

  function speakEnglish(text, accent = 'en-US') {
    if (!text || !window.speechSynthesis) return;
    try {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(String(text));
      utter.lang = accent;
      utter.rate = 0.94;
      const voices = window.speechSynthesis.getVoices();
      const preferred = voices.find((v) => v.lang === accent) || voices.find((v) => v.lang?.startsWith('en'));
      if (preferred) utter.voice = preferred;
      window.speechSynthesis.speak(utter);
    } catch {
      // Best-effort speech synthesis
    }
  }

  function isEnglishSelection(text) {
    const cleaned = String(text || '').trim();
    if (!cleaned) return false;
    const enChars = (cleaned.match(/[A-Za-z]/g) || []).length;
    const cjkChars = (cleaned.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
    return enChars >= 2 && enChars >= cjkChars * 2;
  }

  function shouldOfferSelectionLookup(text) {
    const cleaned = String(text || '').trim();
    if (cleaned.length < 2 || cleaned.length > 2500) return false;
    if (/^(https?:\/\/|www\.|mailto:)/i.test(cleaned)) return false;
    if (/^[\d\s.,:%+\-–—/()[\]{}#$€£¥@!?'"`~^*=_|\\]+$/.test(cleaned)) return false;
    if (isEnglishSelection(cleaned)) return true;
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
    const left = Math.min(Math.max(12, x), window.innerWidth - popRect.width - 12);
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

      const usBtn = document.createElement('button');
      usBtn.className = 'iat-tts-btn';
      usBtn.textContent = '🔊 美';
      usBtn.title = '美式发音';
      usBtn.onclick = () => speakEnglish(card.word, 'en-US');

      const ukBtn = document.createElement('button');
      ukBtn.className = 'iat-tts-btn';
      ukBtn.textContent = '🔊 英';
      ukBtn.title = '英式发音';
      ukBtn.onclick = () => speakEnglish(card.word, 'en-GB');

      metaRow.appendChild(usBtn);
      metaRow.appendChild(ukBtn);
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

      const firstEx = card.examples?.[0] || {};
      saveBtn.onclick = () =>
        markSaved({
          word: card.word,
          phonetic: card.phonetic,
          pos: card.pos,
          meaning: card.contextMeaning || card.commonMeanings?.[0] || '',
          memoryTip: card.memoryTip || '',
          exampleEn: firstEx.en || '',
          exampleZh: firstEx.zh || '',
          contextSentence,
          sourceTitle: document.title || '',
          sourceUrl: window.location.href,
        });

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
          const res = await sendMessage({
            type: 'SAVE_WORD',
            entry: {
              word: v.word,
              phonetic: v.phonetic || '',
              pos: '',
              meaning: v.meaning || '',
              contextSentence: card.word,
              sourceTitle: document.title || '',
              sourceUrl: window.location.href,
            },
          });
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

    const useStudyCard = Boolean(settings.studyMode !== false && isEnglishSelection(cleaned));

    const pop = document.createElement('div');
    pop.className = `iat-popover${useStudyCard ? ' iat-popover-study' : ''}`;
    pop.setAttribute('translate', 'no');

    const header = document.createElement('div');
    header.className = 'iat-popover-header';
    header.innerHTML = useStudyCard ? '<span>英语精学词典</span>' : '<span>沉浸 AI 翻译</span>';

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
    if (e.target.closest?.('.iat-popover, .iat-sel-trigger, .iat-fab')) return;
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
      const isStudy = settings.studyMode !== false && isEnglishSelection(text);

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

      case 'SETTINGS_UPDATED': {
        const prevStyle = settings.style;
        const prevModel = settings.model;
        settings = { ...settings, ...(msg.settings || {}) };
        applyVisualAttributes();
        syncFloatingButtonVisibility();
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
    createFloatingButton();

    // Auto-translate if current domain is in user's autoDomains list and not blocked
    const host = window.location.hostname;
    if (host && !isDomainBlocked() && Array.isArray(settings.autoDomains) && settings.autoDomains.includes(host)) {
      setTimeout(() => startPageTranslation(), 400);
    }
  }

  init();
})();
