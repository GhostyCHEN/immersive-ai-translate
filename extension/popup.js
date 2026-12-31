/**
 * Immersive AI Translate — Popup Controller
 */

'use strict';

const IS_WIN = /Win/i.test(navigator.platform || navigator.userAgent);
const IS_MAC = /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent);
const START_CMD = IS_WIN ? 'start.bat' : './start.sh';
const INSTALL_NATIVE_CMD = IS_WIN
  ? 'powershell -ExecutionPolicy Bypass -File .\\install-native-host-windows.ps1'
  : './install-native-host.sh';
const INSTALL_ASR_CMD = IS_WIN
  ? 'powershell -ExecutionPolicy Bypass -File .\\install-asr-windows.ps1'
  : './install-asr-macos.sh';

let settings = null;
let currentTab = null;
let currentHost = '';
let isPageTranslating = false;
let isLiveAsrActive = false;
let asrReady = false;

const $ = (id) => document.getElementById(id);

function bgMessage(payload) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp || { ok: false, error: '无响应' });
    });
  });
}

function tabMessage(tabId, payload) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, payload, (resp) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(resp || { ok: false });
    });
  });
}

async function updateSetting(partial) {
  const resp = await bgMessage({ type: 'SAVE_SETTINGS', settings: partial });
  if (resp.ok) {
    settings = resp.settings;
  }
}

function renderLiveAsrUI(asrInfo, serverOutdated = false) {
  const btn = $('liveAsrBtn');
  const statusEl = $('asrStatusText');
  const hintEl = $('asrInstallHint');
  const cmdEl = $('asrInstallCmd');

  if (serverOutdated) {
    asrReady = false;
    statusEl.textContent = '本地服务版本较旧，请展开底部点击「重启服务」';
    hintEl.classList.add('hidden');
  } else if (asrInfo) {
    asrReady = Boolean(asrInfo.available);
    if (asrInfo.available) {
      const modeTag = asrInfo.hotServer ? 'whisper-server 热常驻' : asrInfo.engine || 'whisper-cpp';
      statusEl.textContent = isLiveAsrActive
        ? '🔴 正在捕获当前页视频音频并实时翻译…'
        : `就绪（${modeTag} · 日/英/韩）`;
      hintEl.classList.add('hidden');
    } else {
      statusEl.textContent =
        asrInfo.reason === 'MISSING_MODEL' ? '需下载本地日语语音模型' : '需安装本地 Whisper 语音引擎';
      cmdEl.textContent = asrInfo.installHint || INSTALL_ASR_CMD;
      hintEl.classList.remove('hidden');
    }
  } else if (isLiveAsrActive) {
    statusEl.textContent = '🔴 正在捕获当前页视频音频并实时翻译…';
  }

  btn.classList.toggle('active', isLiveAsrActive);
  btn.textContent = isLiveAsrActive ? '⏹ 停止听译' : '开启听译';
}

function renderToggleBtn() {
  const btn = $('toggleBtn');
  const label = $('toggleBtnLabel');
  const retranslateBtn = $('retranslateBtn');

  if (!currentTab || !/^https?:|^file:/i.test(currentTab.url || '')) {
    btn.disabled = true;
    label.textContent = '当前页面不支持翻译';
    retranslateBtn.classList.add('hidden');
    return;
  }

  btn.disabled = false;
  btn.classList.toggle('active', isPageTranslating);
  label.textContent = isPageTranslating ? '恢复原文' : '开始沉浸翻译';
  retranslateBtn.classList.toggle('hidden', !isPageTranslating);
}

function renderSettingsUI() {
  if (!settings) return;

  // Display mode segmented buttons
  document.querySelectorAll('#displayModeGroup .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.value === settings.displayMode);
  });

  // Theme chips
  document.querySelectorAll('#themeGroup .theme-chip').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.value === settings.theme);
  });

  $('styleSelect').value = settings.style || 'natural';
  $('effortSelect').value = settings.effort || 'low';
  $('showFloatingToggle').checked = Boolean(settings.showFloatingButton);
  $('showVocabDrawerToggle').checked = settings.showVocabDrawer !== false;
  $('hoverToggle').checked = Boolean(settings.hoverTranslate);
  $('selectionToggle').checked = Boolean(settings.selectionTranslate);
  $('studyModeToggle').checked = settings.studyMode !== false;
  $('tripleSpaceToggle').checked = settings.tripleSpaceTranslate !== false;
  $('youtubeCaptionsToggle').checked = settings.youtubeCaptions !== false;
  $('subtitleLangSelect').value = settings.subtitleSourceLang || 'auto';
  $('serverUrlInput').value = settings.serverUrl || 'http://127.0.0.1:17865';
  $('batchSizeInput').value = settings.batchSize || 6;
  $('glossaryInput').value = settings.glossary || '';

  if (currentHost) {
    $('autoDomainRow').classList.remove('hidden');
    $('autoDomainLabel').textContent = `自动翻译 ${currentHost}`;
    $('autoDomainToggle').checked = Array.isArray(settings.autoDomains)
      && settings.autoDomains.includes(currentHost);

    $('blockDomainRow').classList.remove('hidden');
    $('blockDomainLabel').textContent = `屏蔽 ${currentHost}（不显示悬浮球）`;
    $('blockDomainToggle').checked = Array.isArray(settings.blockedDomains)
      && settings.blockedDomains.includes(currentHost);
  } else {
    $('autoDomainRow').classList.add('hidden');
    $('blockDomainRow').classList.add('hidden');
  }
}

function populateModels(models, recommendedFastModel = '') {
  const select = $('modelSelect');
  const selected = settings?.model || 'auto-fast';
  select.innerHTML = '';

  const autoOpt = document.createElement('option');
  autoOpt.value = 'auto-fast';
  autoOpt.textContent = recommendedFastModel
    ? `自动极速（${recommendedFastModel}）`
    : '自动极速（Helium / Hydrogen）';
  select.appendChild(autoOpt);

  const defaultOpt = document.createElement('option');
  defaultOpt.value = 'default';
  defaultOpt.textContent = '默认（跟随当前 agy）';
  select.appendChild(defaultOpt);

  const list = Array.isArray(models) ? models : [];
  for (const m of list) {
    const opt = document.createElement('option');
    opt.value = m;
    opt.textContent = m === recommendedFastModel ? `${m} · 推荐极速` : m;
    select.appendChild(opt);
  }

  if (selected !== 'default' && selected !== 'auto-fast' && !list.includes(selected)) {
    const customOpt = document.createElement('option');
    customOpt.value = selected;
    customOpt.textContent = selected;
    select.appendChild(customOpt);
  }
  select.value = selected;
}

async function checkHealth(refresh = false) {
  const pill = $('statusPill');
  const statusText = $('statusText');
  const alertBanner = $('alertBanner');

  pill.className = 'status-pill status-checking';
  statusText.textContent = '检测中…';

  const resp = await bgMessage({ type: 'CHECK_HEALTH', refresh });

  const oneClickBtn = $('oneClickStartBtn');
  const stopServerBtn = $('stopServerBtn');
  const restartServerBtn = $('restartServerBtn');

  if (!resp.ok || !resp.health) {
    pill.className = 'status-pill status-err';
    statusText.textContent = '服务未启动';
    alertBanner.classList.remove('hidden', 'alert-warn');
    oneClickBtn.classList.remove('hidden');
    stopServerBtn.classList.add('hidden');
    restartServerBtn.classList.add('hidden');
    $('alertTitle').textContent = '本地翻译服务未运行';
    $('alertDesc').textContent = '点击下方按钮直接拉起本地服务，或手动在项目目录运行：';
    $('alertCmd').textContent = START_CMD;
    return;
  }

  const h = resp.health;
  $('cacheCount').textContent = String(h.cacheSize ?? 0);
  populateModels(h.models || [], h.recommendedFastModel || '');
  renderLiveAsrUI(h.asr || null, !h.asr);
  oneClickBtn.classList.add('hidden');
  stopServerBtn.classList.remove('hidden');
  restartServerBtn.classList.remove('hidden');

  const statsBar = $('statsBar');
  if (h.stats) {
    const total = h.stats.totalTranslated || 0;
    const hitRate = total > 0 ? Math.round(((h.stats.cacheHits || 0) / total) * 100) : 0;
    const lastMs = h.stats.lastDurationMs ? `${(h.stats.lastDurationMs / 1000).toFixed(1)}s` : '-';
    statsBar.textContent = `本次运行已译 ${total} 段 · 缓存命中 ${hitRate}% · 最近耗时 ${lastMs}`;
    statsBar.classList.remove('hidden');
  }

  if (!h.ok) {
    pill.className = 'status-pill status-err';
    statusText.textContent = '缺少 agy';
    alertBanner.classList.remove('hidden', 'alert-warn');
    $('alertTitle').textContent = '未检测到本地 agy CLI';
    $('alertDesc').textContent = '请先安装 Antigravity CLI (agy)，或确认其在系统 PATH 中。';
    $('alertCmd').textContent = IS_WIN ? 'where agy' : 'which agy';
    return;
  }

  if (h.authenticated === false) {
    pill.className = 'status-pill status-warn';
    statusText.textContent = '需登录 agy';
    alertBanner.classList.remove('hidden');
    alertBanner.classList.add('alert-warn');
    $('alertTitle').textContent = '本地 agy 尚未登录授权';
    $('alertDesc').textContent = '请先在终端运行一次 agy 完成账号登录，即可免 Key 使用：';
    $('alertCmd').textContent = 'agy';
    return;
  }

  pill.className = 'status-pill status-ok';
  statusText.textContent = `已连接 · ${h.engine || 'agy'}`;
  alertBanner.classList.add('hidden');
}

let currentWordbook = [];

function speakWord(text) {
  if (!text || !window.speechSynthesis) return;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(String(text));
    u.lang = 'en-US';
    u.rate = 0.94;
    window.speechSynthesis.speak(u);
  } catch {}
}

function renderWordbook(list) {
  currentWordbook = Array.isArray(list) ? list : [];
  const dueCount = currentWordbook.filter((it) => (Number(it.nextReviewAt) || 0) <= Date.now()).length;
  $('wordbookCount').textContent = dueCount > 0
    ? `${currentWordbook.length} · 待复习 ${dueCount}`
    : String(currentWordbook.length);
  const container = $('wordbookList');
  container.textContent = '';

  if (currentWordbook.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'wordbook-empty';
    empty.textContent = '在英文网页划选单词后点击「词」→「☆ 收藏」，生词就会保存在这里。';
    container.appendChild(empty);
    return;
  }

  for (const item of currentWordbook) {
    const row = document.createElement('div');
    row.className = 'wordbook-item';

    const main = document.createElement('div');
    main.className = 'wordbook-main';

    const head = document.createElement('div');
    head.className = 'wordbook-head';
    const w = document.createElement('span');
    w.className = 'wordbook-word';
    w.textContent = item.word;
    head.appendChild(w);
    if (item.phonetic) {
      const ph = document.createElement('span');
      ph.className = 'wordbook-ph';
      ph.textContent = item.phonetic;
      head.appendChild(ph);
    }
    main.appendChild(head);

    const m = document.createElement('div');
    m.className = 'wordbook-meaning';
    m.textContent = item.pos ? `${item.pos} ${item.meaning}` : item.meaning;
    main.appendChild(m);

    if (item.contextSentence) {
      const ctx = document.createElement('div');
      ctx.className = 'wordbook-ctx';
      ctx.textContent = item.contextSentence;
      ctx.title = item.contextSentence;
      main.appendChild(ctx);
    }

    const btns = document.createElement('div');
    btns.className = 'wordbook-btns';

    const playBtn = document.createElement('button');
    playBtn.className = 'wb-btn';
    playBtn.textContent = '🔊';
    playBtn.title = '朗读';
    playBtn.onclick = () => speakWord(item.word);

    const delBtn = document.createElement('button');
    delBtn.className = 'wb-btn wb-btn-del';
    delBtn.textContent = '✕';
    delBtn.title = '已掌握，移出生词本';
    delBtn.onclick = async () => {
      const resp = await bgMessage({ type: 'DELETE_WORD', word: item.word });
      if (resp?.ok) renderWordbook(resp.wordbook);
    };

    btns.appendChild(playBtn);
    btns.appendChild(delBtn);

    row.appendChild(main);
    row.appendChild(btns);
    container.appendChild(row);
  }
}

async function loadWordbook() {
  const resp = await bgMessage({ type: 'GET_WORDBOOK' });
  if (resp?.ok) renderWordbook(resp.wordbook);
}

function csvCell(val) {
  return `"${String(val || '').replace(/"/g, '""').replace(/\r?\n/g, ' ')}"`;
}

async function init() {
  // 1. Load settings
  const settingsResp = await bgMessage({ type: 'GET_SETTINGS' });
  if (settingsResp.ok) {
    settings = settingsResp.settings;
  }

  // 2. Inspect active tab
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tab || null;
  if (tab?.url && /^https?:/i.test(tab.url)) {
    try {
      currentHost = new URL(tab.url).hostname;
    } catch {
      currentHost = '';
    }
    const pageState = await tabMessage(tab.id, { type: 'GET_PAGE_STATE' });
    if (pageState?.ok) {
      isPageTranslating = Boolean(pageState.isTranslating);
    }
  }

  const asrState = await bgMessage({ type: 'GET_LIVE_ASR_STATE' });
  if (asrState?.ok) {
    isLiveAsrActive = Boolean(asrState.active && asrState.tabId === currentTab?.id);
  }

  renderSettingsUI();
  renderToggleBtn();
  renderLiveAsrUI(null);
  loadWordbook();
  const kbdEl = document.querySelector('#toggleBtn .kbd');
  if (kbdEl) kbdEl.textContent = IS_MAC ? 'Option+T' : 'Alt+T';
  checkHealth(false);

  // Event bindings ----------------------------------------------------------

  $('statusPill').addEventListener('click', () => checkHealth(true));
  $('recheckBtn').addEventListener('click', () => checkHealth(true));

  $('oneClickStartBtn').addEventListener('click', async () => {
    const btn = $('oneClickStartBtn');
    btn.disabled = true;
    btn.textContent = '正在后台启动服务…';
    const resp = await bgMessage({ type: 'START_LOCAL_SERVER' });
    btn.disabled = false;
    btn.textContent = '一键启动本地服务';

    if (resp?.ok) {
      await checkHealth(true);
      return;
    }

    if (resp?.code === 'NATIVE_HOST_NOT_INSTALLED') {
      $('alertTitle').textContent = '需先完成一次性「一键启动」授权注册';
      $('alertDesc').textContent = '在项目目录执行一次下面命令（之后即可永久一键启动，或直接免开终端）：';
      $('alertCmd').textContent = INSTALL_NATIVE_CMD;
      return;
    }

    $('alertTitle').textContent = '自动启动失败';
    $('alertDesc').textContent = resp?.error || '请尝试手动在终端启动本地服务：';
    $('alertCmd').textContent = START_CMD;
  });

  $('restartServerBtn').addEventListener('click', async () => {
    const out = $('testOutput');
    out.classList.remove('hidden');
    out.textContent = '正在重启本地服务以加载最新版本…';
    const resp = await bgMessage({ type: 'RESTART_LOCAL_SERVER' });
    if (resp?.ok) {
      out.textContent = '✓ 本地服务已重启！';
      await checkHealth(true);
    } else {
      out.textContent = `✕ 重启失败：${resp?.error || '请确认已执行 install-native-host'}`;
    }
  });

  $('stopServerBtn').addEventListener('click', async () => {
    const out = $('testOutput');
    out.classList.remove('hidden');
    out.textContent = '正在停止本地服务…';
    const resp = await bgMessage({ type: 'STOP_LOCAL_SERVER' });
    if (resp?.ok) {
      out.textContent = '已发送停止指令。';
      setTimeout(() => checkHealth(true), 400);
    } else {
      out.textContent = `停止失败：${resp?.error || '请先运行 install-native-host 注册本地启动器'}`;
    }
  });

  $('copyCmdBtn').addEventListener('click', async () => {
    const cmd = $('alertCmd').textContent || START_CMD;
    await navigator.clipboard.writeText(cmd);
    $('copyCmdBtn').textContent = '已复制';
    setTimeout(() => ($('copyCmdBtn').textContent = '复制'), 1500);
  });

  $('copyAsrCmdBtn').addEventListener('click', async () => {
    await navigator.clipboard.writeText($('asrInstallCmd').textContent || INSTALL_ASR_CMD);
    $('copyAsrCmdBtn').textContent = '已复制';
    setTimeout(() => ($('copyAsrCmdBtn').textContent = '复制'), 1500);
  });

  $('liveAsrBtn').addEventListener('click', async () => {
    if (!currentTab?.id) return;
    const btn = $('liveAsrBtn');
    btn.disabled = true;
    try {
      if (isLiveAsrActive) {
        await bgMessage({ type: 'STOP_LIVE_ASR' });
        isLiveAsrActive = false;
        renderLiveAsrUI({ available: asrReady, engine: 'whisper-cpp' });
        return;
      }

      const lang = settings?.subtitleSourceLang === 'auto' ? 'ja' : settings?.subtitleSourceLang || 'ja';
      btn.textContent = '启动中…';
      const resp = await bgMessage({
        type: 'START_LIVE_ASR',
        tabId: currentTab.id,
        sourceLang: lang,
      });

      if (resp?.ok) {
        isLiveAsrActive = true;
        asrReady = true;
        renderLiveAsrUI({ available: true, engine: 'whisper-cpp' });
      } else {
        $('asrStatusText').textContent = resp?.error || '启动失败';
        if (resp?.code === 'ASR_NOT_INSTALLED') {
          $('asrInstallHint').classList.remove('hidden');
          $('asrInstallCmd').textContent = INSTALL_ASR_CMD;
        }
      }
    } finally {
      btn.disabled = false;
      renderLiveAsrUI(null);
    }
  });

  $('toggleBtn').addEventListener('click', async () => {
    if (!currentTab?.id) return;
    const resp = await tabMessage(currentTab.id, { type: 'TOGGLE_TRANSLATE' });
    if (resp?.ok) {
      isPageTranslating = Boolean(resp.isTranslating);
      renderToggleBtn();
    } else {
      // Tab might have been opened before extension install/reload
      $('testOutput').classList.remove('hidden');
      $('testOutput').textContent = '提示：请先刷新当前网页，再点击开始翻译。';
      document.querySelector('.advanced').open = true;
    }
  });

  $('retranslateBtn').addEventListener('click', async () => {
    if (!currentTab?.id) return;
    await tabMessage(currentTab.id, { type: 'RETRANSLATE' });
  });

  document.querySelectorAll('#displayModeGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await updateSetting({ displayMode: btn.dataset.value });
      renderSettingsUI();
    });
  });

  document.querySelectorAll('#themeGroup .theme-chip').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await updateSetting({ theme: btn.dataset.value });
      renderSettingsUI();
    });
  });

  $('styleSelect').addEventListener('change', (e) => updateSetting({ style: e.target.value }));
  $('modelSelect').addEventListener('change', (e) => updateSetting({ model: e.target.value }));
  $('effortSelect').addEventListener('change', (e) => updateSetting({ effort: e.target.value }));

  $('showFloatingToggle').addEventListener('change', (e) =>
    updateSetting({ showFloatingButton: e.target.checked })
  );
  $('showVocabDrawerToggle').addEventListener('change', (e) =>
    updateSetting({ showVocabDrawer: e.target.checked })
  );
  $('hoverToggle').addEventListener('change', (e) =>
    updateSetting({ hoverTranslate: e.target.checked })
  );
  $('selectionToggle').addEventListener('change', (e) =>
    updateSetting({ selectionTranslate: e.target.checked })
  );
  $('studyModeToggle').addEventListener('change', (e) =>
    updateSetting({ studyMode: e.target.checked })
  );
  $('tripleSpaceToggle').addEventListener('change', (e) =>
    updateSetting({ tripleSpaceTranslate: e.target.checked })
  );
  $('youtubeCaptionsToggle').addEventListener('change', (e) =>
    updateSetting({ youtubeCaptions: e.target.checked })
  );
  $('subtitleLangSelect').addEventListener('change', (e) =>
    updateSetting({ subtitleSourceLang: e.target.value })
  );

  $('exportBackupBtn').addEventListener('click', () => {
    const backup = {
      app: 'immersive-ai-translate',
      version: '1.9.0',
      exportedAt: new Date().toISOString(),
      settings,
      wordbook: currentWordbook,
    };
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `immersive-ai-translate-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    const out = $('testOutput');
    out.classList.remove('hidden');
    out.textContent = `✓ 已导出配置与 ${currentWordbook.length} 条生词备份。`;
  });

  $('importBackupBtn').addEventListener('click', () => {
    $('importBackupFile').click();
  });

  $('importBackupFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const out = $('testOutput');
    out.classList.remove('hidden');
    try {
      const parsed = JSON.parse(await file.text());
      const resp = await bgMessage({ type: 'IMPORT_BACKUP', backup: parsed });
      if (resp?.ok) {
        settings = resp.settings;
        renderSettingsUI();
        renderWordbook(resp.wordbook || []);
        out.textContent = `✓ 已恢复配置并合并生词本（当前共 ${(resp.wordbook || []).length} 词）。`;
      } else {
        out.textContent = `✕ 恢复失败：${resp?.error || '未知错误'}`;
      }
    } catch {
      out.textContent = '✕ 备份文件格式无效，请选择正确的 JSON 备份文件。';
    } finally {
      e.target.value = '';
    }
  });

  $('exportAnkiBtn').addEventListener('click', () => {
    if (currentWordbook.length === 0) return;
    const rows = [
      ['Front', 'Back', 'Context', 'Source'].map(csvCell).join(','),
      ...currentWordbook.map((it) => {
        const front = it.phonetic ? `${it.word} ${it.phonetic}` : it.word;
        const back = [
          it.pos ? `${it.pos} ${it.meaning}` : it.meaning,
          it.memoryTip ? `助记：${it.memoryTip}` : '',
          it.exampleEn ? `${it.exampleEn} (${it.exampleZh || ''})` : '',
        ]
          .filter(Boolean)
          .join(' | ');
        return [front, back, it.contextSentence || '', it.sourceTitle || ''].map(csvCell).join(',');
      }),
    ];
    const blob = new Blob(['\uFEFF' + rows.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `english-wordbook-${new Date().toISOString().slice(0, 10)}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });

  $('copyMarkdownBtn').addEventListener('click', async () => {
    if (currentWordbook.length === 0) return;
    const md = [
      '# 英语生词本',
      '',
      ...currentWordbook.map((it) => {
        const lines = [
          `## ${it.word} ${it.phonetic ? `\`${it.phonetic}\`` : ''} ${it.pos || ''}`.trim(),
          `- **释义**：${it.meaning}`,
        ];
        if (it.memoryTip) lines.push(`- **助记**：${it.memoryTip}`);
        if (it.exampleEn) lines.push(`- **例句**：${it.exampleEn}（${it.exampleZh || ''}）`);
        if (it.contextSentence) lines.push(`- **原句**：> ${it.contextSentence}`);
        if (it.sourceUrl) lines.push(`- **来源**：[${it.sourceTitle || it.sourceUrl}](${it.sourceUrl})`);
        return lines.join('\n');
      }),
    ].join('\n\n');
    await navigator.clipboard.writeText(md);
    $('copyMarkdownBtn').textContent = '已复制';
    setTimeout(() => ($('copyMarkdownBtn').textContent = '复制 Markdown'), 1500);
  });

  $('autoDomainToggle').addEventListener('change', async (e) => {
    if (!currentHost) return;
    const autoList = new Set(settings.autoDomains || []);
    const blockList = new Set(settings.blockedDomains || []);
    if (e.target.checked) {
      autoList.add(currentHost);
      blockList.delete(currentHost);
    } else {
      autoList.delete(currentHost);
    }
    await updateSetting({
      autoDomains: Array.from(autoList),
      blockedDomains: Array.from(blockList),
    });
    renderSettingsUI();
  });

  $('blockDomainToggle').addEventListener('change', async (e) => {
    if (!currentHost) return;
    const blockList = new Set(settings.blockedDomains || []);
    const autoList = new Set(settings.autoDomains || []);
    if (e.target.checked) {
      blockList.add(currentHost);
      autoList.delete(currentHost);
    } else {
      blockList.delete(currentHost);
    }
    await updateSetting({
      blockedDomains: Array.from(blockList),
      autoDomains: Array.from(autoList),
    });
    renderSettingsUI();
  });

  $('saveGlossaryBtn').addEventListener('click', async () => {
    await updateSetting({ glossary: $('glossaryInput').value });
    $('saveGlossaryBtn').textContent = '已保存';
    setTimeout(() => ($('saveGlossaryBtn').textContent = '保存'), 1500);
  });

  $('saveServerBtn').addEventListener('click', async () => {
    const url = $('serverUrlInput').value.trim();
    if (!url) return;
    await updateSetting({ serverUrl: url });
    checkHealth(true);
  });

  $('batchSizeInput').addEventListener('change', (e) => {
    const val = Math.max(2, Math.min(12, Number(e.target.value) || 6));
    e.target.value = val;
    updateSetting({ batchSize: val });
  });

  $('clearCacheBtn').addEventListener('click', async () => {
    const resp = await bgMessage({ type: 'CLEAR_CACHE' });
    if (resp.ok) {
      $('cacheCount').textContent = '0';
      $('testOutput').classList.remove('hidden');
      $('testOutput').textContent = '已清空本地翻译缓存。';
    }
  });

  $('testTranslateBtn').addEventListener('click', async () => {
    const out = $('testOutput');
    out.classList.remove('hidden');
    out.textContent = '正在调用本地 agy 测试翻译…';
    const resp = await bgMessage({
      type: 'TRANSLATE_SINGLE',
      text: 'Immersive translation powered by your local Antigravity client is ready.',
    });
    if (resp.ok) {
      out.textContent = `✓ 成功 (${resp.durationMs}ms${resp.cached ? ', 命中缓存' : ''})：${resp.text}`;
      checkHealth(false);
    } else {
      out.textContent = `✕ 失败：${resp.error}`;
    }
  });
}

init();
