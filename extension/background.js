/**
 * Immersive AI Translate — Background Service Worker (Manifest V3)
 *
 * Proxies translation requests to the local Antigravity bridge server so HTTPS
 * pages never hit Mixed Content / PNA / CSP restrictions.
 */

'use strict';

const NATIVE_HOST_NAME = 'com.antigravity.immersive_ai_translate';
let autoStartPromise = null;
let liveAsrTabId = null;

const DEFAULT_SETTINGS = {
  serverUrl: 'http://127.0.0.1:17865',
  displayMode: 'bilingual', // 'bilingual' | 'translationOnly'
  style: 'natural',         // 'natural' | 'tech' | 'academic' | 'casual'
  theme: 'border',          // 'border' | 'clean' | 'soft' | 'underline'
  model: 'auto-fast',       // 'auto-fast' | 'default' | specific model name
  effort: 'low',            // 'low' | 'medium' | 'high'
  showFloatingButton: true,
  showVocabDrawer: true,
  highlightVocab: true,
  hoverTranslate: true,
  selectionTranslate: true,
  studyMode: true,
  tripleSpaceTranslate: true,
  youtubeCaptions: true,
  subtitleSourceLang: 'auto', // 'auto' | 'ja' | 'en' | 'ko'
  liveCaptionScale: 1,
  liveCaptionBottom: 52,
  batchSize: 6,
  glossary: '',
  autoDomains: [],
  blockedDomains: [],
};

async function getSettings() {
  const stored = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(stored.settings || {}) };
}

async function getWordbook() {
  const stored = await chrome.storage.local.get('wordbook');
  return Array.isArray(stored.wordbook) ? stored.wordbook : [];
}

async function broadcastWordbook(wordbook) {
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id && tab.url && /^https?:|^file:/i.test(tab.url)) {
      chrome.tabs.sendMessage(tab.id, { type: 'WORDBOOK_UPDATED', wordbook }).catch(() => {});
    }
  }
}

async function saveWordbookEntry(entry) {
  const list = await getWordbook();
  const key = String(entry.word || '').trim().toLowerCase();
  if (!key) return list;
  const existing = list.find((it) => String(it.word || '').trim().toLowerCase() === key);
  const filtered = list.filter((it) => String(it.word || '').trim().toLowerCase() !== key);
  const next = [
    {
      word: String(entry.word || '').trim(),
      lang: String(entry.lang || existing?.lang || 'en'),
      phonetic: String(entry.phonetic || existing?.phonetic || ''),
      pos: String(entry.pos || existing?.pos || ''),
      meaning: String(entry.meaning || existing?.meaning || ''),
      memoryTip: String(entry.memoryTip || existing?.memoryTip || ''),
      exampleEn: String(entry.exampleEn || existing?.exampleEn || ''),
      exampleZh: String(entry.exampleZh || existing?.exampleZh || ''),
      contextSentence: String(entry.contextSentence || existing?.contextSentence || ''),
      sourceTitle: String(entry.sourceTitle || existing?.sourceTitle || ''),
      sourceUrl: String(entry.sourceUrl || existing?.sourceUrl || ''),
      savedAt: existing?.savedAt || Date.now(),
      mastery: existing?.mastery ?? 0,
      intervalDays: existing?.intervalDays ?? 0,
      reviewCount: existing?.reviewCount ?? 0,
      nextReviewAt: existing?.nextReviewAt ?? 0,
      lastReviewedAt: existing?.lastReviewedAt ?? 0,
    },
    ...filtered,
  ].slice(0, 1000);
  await chrome.storage.local.set({ wordbook: next });
  broadcastWordbook(next);
  return next;
}

const DAY_MS = 24 * 60 * 60 * 1000;

async function reviewWordbookEntry(word, quality) {
  const list = await getWordbook();
  const key = String(word || '').trim().toLowerCase();
  const now = Date.now();
  const next = list.map((it) => {
    if (String(it.word || '').trim().toLowerCase() !== key) return it;
    const prevMastery = Number(it.mastery) || 0;
    const prevInterval = Number(it.intervalDays) || 0;
    let mastery = prevMastery;
    let intervalDays = prevInterval;
    let nextReviewAt = now;

    if (quality === 'again') {
      mastery = Math.max(0, prevMastery - 1);
      intervalDays = 0;
      nextReviewAt = now + 10 * 60 * 1000; // 10 min
    } else if (quality === 'hard') {
      mastery = Math.min(5, Math.max(1, prevMastery));
      intervalDays = Math.max(1, Math.round((prevInterval || 1) * 1.2));
      nextReviewAt = now + intervalDays * DAY_MS;
    } else if (quality === 'easy') {
      mastery = 5;
      intervalDays = Math.max(7, Math.round((prevInterval || 3) * 3));
      nextReviewAt = now + intervalDays * DAY_MS;
    } else {
      // 'good'
      mastery = Math.min(5, prevMastery + 1);
      intervalDays = prevInterval < 1 ? 1 : prevInterval === 1 ? 3 : Math.round(prevInterval * 2.2);
      nextReviewAt = now + intervalDays * DAY_MS;
    }

    return {
      ...it,
      mastery,
      intervalDays,
      reviewCount: (Number(it.reviewCount) || 0) + 1,
      lastReviewedAt: now,
      nextReviewAt,
    };
  });

  await chrome.storage.local.set({ wordbook: next });
  broadcastWordbook(next);
  return next;
}

async function deleteWordbookEntry(word) {
  const list = await getWordbook();
  const key = String(word || '').trim().toLowerCase();
  const next = list.filter((it) => String(it.word || '').trim().toLowerCase() !== key);
  await chrome.storage.local.set({ wordbook: next });
  broadcastWordbook(next);
  return next;
}

async function saveSettings(partial) {
  const current = await getSettings();
  const next = { ...current, ...partial };
  await chrome.storage.local.set({ settings: next });

  // Notify all tabs so live settings (theme, displayMode, floating button, etc.) apply immediately
  const tabs = await chrome.tabs.query({});
  for (const tab of tabs) {
    if (tab.id && tab.url && /^https?:|^file:/i.test(tab.url)) {
      chrome.tabs.sendMessage(tab.id, { type: 'SETTINGS_UPDATED', settings: next }).catch(() => {});
    }
  }
  return next;
}

function resolveEffectiveStyle(configuredStyle, hostname) {
  if (configuredStyle && configuredStyle !== 'auto') return configuredStyle;
  const host = String(hostname || '').toLowerCase();
  if (!host) return 'natural';
  if (
    /(github\.com|gitlab\.com|stackoverflow\.com|stackexchange\.com|developer\.mozilla\.org|npmjs\.com|pypi\.org|pkg\.go\.dev|rust-lang\.org|kubernetes\.io|docker\.com|vercel\.com|cloudflare\.com|openai\.com|anthropic\.com|ai\.google\.dev)/i.test(host) ||
    /^(docs|dev|developer|api|learn|reference)\./i.test(host)
  ) {
    return 'tech';
  }
  if (
    /(arxiv\.org|nature\.com|science\.org|ieee\.org|acm\.org|springer\.com|sciencedirect\.com|openreview\.net|wikipedia\.org|scholar\.google|pubmed\.)/i.test(host)
  ) {
    return 'academic';
  }
  if (
    /(x\.com|twitter\.com|reddit\.com|news\.ycombinator\.com|producthunt\.com|substack\.com|threads\.net|youtube\.com)/i.test(host)
  ) {
    return 'casual';
  }
  return 'natural';
}

function normalizeServerUrl(url) {
  return String(url || DEFAULT_SETTINGS.serverUrl).trim().replace(/\/+$/, '');
}

async function fetchJson(url, options = {}, timeoutMs = 95000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const text = await resp.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: text };
    }
    if (!resp.ok) {
      const err = new Error(data.error || `本地服务返回错误 (${resp.status})`);
      err.code = data.code || `HTTP_${resp.status}`;
      throw err;
    }
    return data;
  } catch (err) {
    if (err.name === 'AbortError') {
      const timeoutErr = new Error('连接本地翻译服务超时，请稍后重试。');
      timeoutErr.code = 'TIMEOUT';
      throw timeoutErr;
    }
    if (err.message && (err.message.includes('Failed to fetch') || err.message.includes('NetworkError'))) {
      const connErr = new Error('无法连接本地翻译服务，请先启动本地服务（Windows 运行 start.bat，macOS 运行 ./start.sh）。');
      connErr.code = 'SERVER_UNREACHABLE';
      throw connErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function sendNativeHost(payload) {
  return new Promise((resolve, reject) => {
    if (!chrome.runtime.sendNativeMessage) {
      const err = new Error('当前浏览器不支持 Native Messaging 一键启动。');
      err.code = 'NATIVE_HOST_UNSUPPORTED';
      return reject(err);
    }
    try {
      chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload, (resp) => {
        if (chrome.runtime.lastError) {
          const msg = chrome.runtime.lastError.message || 'Native host error';
          const err = new Error(msg);
          if (/not found|forbidden|exited/i.test(msg)) {
            err.code = 'NATIVE_HOST_NOT_INSTALLED';
          } else {
            err.code = 'NATIVE_HOST_ERROR';
          }
          return reject(err);
        }
        resolve(resp || { ok: false, error: 'Native host 未返回响应' });
      });
    } catch (err) {
      err.code = 'NATIVE_HOST_ERROR';
      reject(err);
    }
  });
}

async function startLocalServer(serverUrl) {
  if (autoStartPromise) return autoStartPromise;
  autoStartPromise = sendNativeHost({ action: 'start', serverUrl })
    .finally(() => {
      autoStartPromise = null;
    });
  return autoStartPromise;
}

async function fetchJsonWithAutoStart(baseUrl, pathname, options, timeoutMs = 95000) {
  try {
    return await fetchJson(`${baseUrl}${pathname}`, options, timeoutMs);
  } catch (err) {
    if (err.code !== 'SERVER_UNREACHABLE') throw err;
    // Try silently starting local server via Native Messaging once
    try {
      const started = await startLocalServer(baseUrl);
      if (started?.ok) {
        return await fetchJson(`${baseUrl}${pathname}`, options, timeoutMs);
      }
    } catch {
      // Native host not installed or failed -> surface original SERVER_UNREACHABLE
    }
    throw err;
  }
}

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL('offscreen.html')],
  });
  if (existing.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['USER_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Capture browser tab video audio for real-time Japanese speech recognition and bilingual subtitle translation.',
  });
}

async function startLiveAsrForTab(tabId, sourceLangOverride) {
  const settings = await getSettings();
  const baseUrl = normalizeServerUrl(settings.serverUrl);

  // Verify server & ASR readiness (auto-starting local server via Native Host if needed)
  const health = await fetchJsonWithAutoStart(baseUrl, '/health', { method: 'GET' }, 10000);
  if (!health?.asr?.available) {
    const err = new Error(
      health?.asr?.reason === 'MISSING_MODEL'
        ? '检测到 whisper-cli，但缺少日语语音模型，请运行安装脚本下载模型。'
        : '尚未安装本地日语语音识别引擎（whisper-cpp），请先运行安装脚本。'
    );
    err.code = 'ASR_NOT_INSTALLED';
    throw err;
  }

  await ensureOffscreenDocument();
  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id) => {
      if (chrome.runtime.lastError || !id) {
        return reject(new Error(chrome.runtime.lastError?.message || '无法获取当前标签页音频流权限'));
      }
      resolve(id);
    });
  });

  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const lang = sourceLangOverride || (settings.subtitleSourceLang === 'auto' ? 'ja' : settings.subtitleSourceLang) || 'ja';

  const startResp = await chrome.runtime.sendMessage({
    type: 'OFFSCREEN_START_CAPTURE',
    streamId,
    tabId,
    sourceLang: lang,
    serverUrl: baseUrl,
    model: settings.model,
    effort: settings.effort,
    contextTitle: tab?.title || '',
    glossary: settings.glossary || '',
  });

  if (!startResp?.ok) {
    throw new Error(startResp?.error || '音频捕获启动失败');
  }

  liveAsrTabId = tabId;
  chrome.tabs.sendMessage(tabId, { type: 'LIVE_ASR_STATE', active: true, sourceLang: lang }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text: '🎙' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#ef4444' }).catch(() => {});
  return { ok: true, active: true, tabId, sourceLang: lang };
}

async function stopLiveAsr() {
  const prevTabId = liveAsrTabId;
  liveAsrTabId = null;
  await chrome.runtime.sendMessage({ type: 'OFFSCREEN_STOP_CAPTURE' }).catch(() => {});
  if (prevTabId) {
    chrome.tabs.sendMessage(prevTabId, { type: 'LIVE_ASR_STATE', active: false }).catch(() => {});
    chrome.action.setBadgeText({ tabId: prevTabId, text: '' }).catch(() => {});
  }
  return { ok: true, active: false };
}

chrome.tabs.onRemoved.addListener((tabId) => {
  if (tabId === liveAsrTabId) {
    stopLiveAsr().catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Lifecycle & Context Menus
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'iat-toggle-page',
      title: '沉浸 AI 翻译：翻译 / 恢复当前页面 (Alt+T)',
      contexts: ['page', 'frame'],
    });
    chrome.contextMenus.create({
      id: 'iat-translate-selection',
      title: '沉浸 AI 翻译：精学 / 翻译选中词句',
      contexts: ['selection'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab?.id) return;
  if (info.menuItemId === 'iat-toggle-page') {
    chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_TRANSLATE' }).catch(() => {});
  } else if (info.menuItemId === 'iat-translate-selection') {
    chrome.tabs
      .sendMessage(tab.id, {
        type: 'TRANSLATE_SELECTION_TEXT',
        text: info.selectionText || '',
      })
      .catch(() => {});
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  if (command === 'toggle-translate') {
    chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_TRANSLATE' }).catch(() => {});
  } else if (command === 'toggle-display-mode') {
    chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_DISPLAY_MODE' }).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Message Router
// ---------------------------------------------------------------------------

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    switch (msg?.type) {
      case 'GET_SETTINGS': {
        const settings = await getSettings();
        return { ok: true, settings };
      }

      case 'SAVE_SETTINGS': {
        const settings = await saveSettings(msg.settings || {});
        return { ok: true, settings };
      }

      case 'CHECK_HEALTH': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(msg.serverUrl || settings.serverUrl);
        const query = msg.refresh ? '?refresh=1' : '';
        const data = await fetchJson(`${baseUrl}/health${query}`, { method: 'GET' }, 10000);
        return { ok: true, health: data };
      }

      case 'START_LOCAL_SERVER': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(msg.serverUrl || settings.serverUrl);
        const resp = await startLocalServer(baseUrl);
        return resp;
      }

      case 'STOP_LOCAL_SERVER': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(msg.serverUrl || settings.serverUrl);
        const resp = await sendNativeHost({ action: 'stop', serverUrl: baseUrl });
        return resp;
      }

      case 'RESTART_LOCAL_SERVER': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(msg.serverUrl || settings.serverUrl);
        const resp = await sendNativeHost({ action: 'restart', serverUrl: baseUrl });
        return resp;
      }

      case 'TRANSLATE_BATCH': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(settings.serverUrl);
        const host = msg.hostname || (sender.tab?.url ? new URL(sender.tab.url).hostname : '');
        const resolvedStyle = resolveEffectiveStyle(msg.style || settings.style, host);
        const data = await fetchJsonWithAutoStart(baseUrl, '/translate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            items: msg.items,
            targetLang: msg.targetLang || '简体中文',
            style: resolvedStyle,
            model: msg.model || settings.model,
            effort: msg.effort || settings.effort,
            contextTitle: msg.contextTitle || '',
            glossary: settings.glossary || '',
          }),
        });
        return { ok: true, results: data.results || [], durationMs: data.durationMs || 0 };
      }

      case 'TRANSLATE_SINGLE': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(settings.serverUrl);
        const host = msg.hostname || (sender.tab?.url ? new URL(sender.tab.url).hostname : '');
        const resolvedStyle = resolveEffectiveStyle(msg.style || settings.style, host);
        const data = await fetchJsonWithAutoStart(baseUrl, '/translate/single', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: msg.text,
            targetLang: msg.targetLang || '简体中文',
            sourceLang: msg.sourceLang || 'auto',
            style: resolvedStyle,
            model: msg.model || settings.model,
            effort: msg.effort || settings.effort,
            contextTitle: msg.contextTitle || '',
            prevContext: msg.prevContext || '',
            glossary: settings.glossary || '',
          }),
        });
        return { ok: true, text: data.text || '', cached: Boolean(data.cached), durationMs: data.durationMs || 0 };
      }

      case 'STUDY_SELECTION': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(settings.serverUrl);
        const data = await fetchJsonWithAutoStart(baseUrl, '/study', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            text: msg.text,
            contextSentence: msg.contextSentence || '',
            contextTitle: msg.contextTitle || '',
            model: msg.model || settings.model,
            effort: msg.effort || settings.effort,
          }),
        });
        return {
          ok: true,
          card: data.card,
          cached: Boolean(data.cached),
          durationMs: data.durationMs || 0,
        };
      }

      case 'EXTRACT_PAGE_VOCAB': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(settings.serverUrl);
        const data = await fetchJsonWithAutoStart(baseUrl, '/extract-vocab', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            articleText: msg.articleText,
            contextTitle: msg.contextTitle || '',
            count: msg.count || 10,
            model: msg.model || settings.model,
            effort: msg.effort || settings.effort,
          }),
        });
        return {
          ok: true,
          summary: data.summary || '',
          items: data.items || [],
          cached: Boolean(data.cached),
          durationMs: data.durationMs || 0,
        };
      }

      case 'GET_WORDBOOK': {
        const wordbook = await getWordbook();
        return { ok: true, wordbook };
      }

      case 'SAVE_WORD': {
        const wordbook = await saveWordbookEntry(msg.entry || {});
        return { ok: true, wordbook };
      }

      case 'REVIEW_WORD': {
        const wordbook = await reviewWordbookEntry(msg.word || '', msg.quality || 'good');
        return { ok: true, wordbook };
      }

      case 'DELETE_WORD': {
        const wordbook = await deleteWordbookEntry(msg.word || '');
        return { ok: true, wordbook };
      }

      case 'IMPORT_BACKUP': {
        const payload = msg.backup || {};
        let nextSettings = await getSettings();
        if (payload.settings && typeof payload.settings === 'object') {
          nextSettings = await saveSettings(payload.settings);
        }
        let nextWordbook = await getWordbook();
        if (Array.isArray(payload.wordbook)) {
          const map = new Map();
          for (const it of nextWordbook) {
            const k = String(it?.word || '').trim().toLowerCase();
            if (k) map.set(k, it);
          }
          for (const it of payload.wordbook) {
            const k = String(it?.word || '').trim().toLowerCase();
            if (k && !map.has(k)) map.set(k, it);
          }
          nextWordbook = Array.from(map.values()).slice(0, 1000);
          await chrome.storage.local.set({ wordbook: nextWordbook });
          broadcastWordbook(nextWordbook);
        }
        return { ok: true, settings: nextSettings, wordbook: nextWordbook };
      }

      case 'CLEAR_WORDBOOK': {
        await chrome.storage.local.set({ wordbook: [] });
        broadcastWordbook([]);
        return { ok: true, wordbook: [] };
      }

      case 'START_LIVE_ASR': {
        const targetTabId = msg.tabId || sender.tab?.id;
        if (!targetTabId) return { ok: false, error: '未找到目标标签页' };
        return await startLiveAsrForTab(targetTabId, msg.sourceLang);
      }

      case 'STOP_LIVE_ASR': {
        return await stopLiveAsr();
      }

      case 'GET_LIVE_ASR_STATE': {
        return { ok: true, active: Boolean(liveAsrTabId), tabId: liveAsrTabId };
      }

      case 'OFFSCREEN_CAPTION_RESULT': {
        if (msg.tabId) {
          chrome.tabs
            .sendMessage(msg.tabId, {
              type: 'LIVE_CAPTION_UPDATE',
              original: msg.original,
              translated: msg.translated,
              interim: Boolean(msg.interim),
              durationMs: msg.durationMs || 0,
            })
            .catch(() => {});
        }
        return { ok: true };
      }

      case 'OFFSCREEN_CAPTURE_ERROR': {
        if (msg.tabId) {
          chrome.tabs
            .sendMessage(msg.tabId, {
              type: 'LIVE_ASR_ERROR',
              code: msg.code,
              error: msg.error,
            })
            .catch(() => {});
        }
        if (msg.code === 'ASR_NOT_INSTALLED') {
          await stopLiveAsr();
        }
        return { ok: true };
      }

      case 'OFFSCREEN_CAPTURE_STOPPED': {
        await stopLiveAsr();
        return { ok: true };
      }

      case 'CLEAR_CACHE': {
        const settings = await getSettings();
        const baseUrl = normalizeServerUrl(settings.serverUrl);
        const data = await fetchJson(`${baseUrl}/cache/clear`, { method: 'POST' }, 5000);
        return { ok: true, ...data };
      }

      case 'UPDATE_BADGE': {
        const tabId = sender.tab?.id;
        if (tabId) {
          const text = msg.text || '';
          const color = msg.color || '#2563eb';
          await chrome.action.setBadgeText({ tabId, text });
          if (text) {
            await chrome.action.setBadgeBackgroundColor({ tabId, color });
          }
        }
        return { ok: true };
      }

      default:
        return { ok: false, error: 'Unknown message type' };
    }
  })()
    .then(sendResponse)
    .catch((err) => {
      sendResponse({
        ok: false,
        error: err.message || '请求失败',
        code: err.code || 'ERROR',
      });
    });

  return true; // Keep message channel open for async sendResponse
});
