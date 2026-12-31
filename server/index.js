#!/usr/bin/env node
/**
 * Immersive AI Translate — Local Bridge Server
 *
 * Bridges the Chrome Extension to the local Antigravity CLI (`agy`)
 * without requiring any separate API keys.
 *
 * Zero external npm dependencies (uses Node.js built-ins only).
 */

'use strict';

const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 17865);
const WHISPER_SERVER_PORT = Number(process.env.WHISPER_SERVER_PORT || 17866);
const WHISPER_IDLE_MS = 10 * 60 * 1000;
const SERVER_VERSION = '2.1.0';
const MAX_CONCURRENCY = Math.max(1, Number(process.env.MAX_CONCURRENCY || 1));
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 90000);
const MAX_CACHE_ENTRIES = Number(process.env.MAX_CACHE_ENTRIES || 5000);
const MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

const IS_WIN = process.platform === 'win32';
const WORKDIR = path.join(os.tmpdir(), 'immersive-ai-translate-workdir');
const CACHE_DIR =
  IS_WIN && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'immersive-ai-translate')
    : path.join(os.homedir(), '.cache', 'immersive-ai-translate');
const CACHE_FILE = path.join(CACHE_DIR, 'cache.json');

fs.mkdirSync(WORKDIR, { recursive: true });
fs.mkdirSync(CACHE_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Locate `agy` (or fallback `gemini`) binary across macOS, Windows, and Linux
// ---------------------------------------------------------------------------

function fileExistsExecutable(filePath) {
  try {
    fs.accessSync(filePath, IS_WIN ? fs.constants.F_OK : fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function findInPath(cmdName) {
  try {
    if (IS_WIN) {
      const out = execFileSync('where.exe', [cmdName], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        windowsHide: true,
      });
      const lines = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      // Prefer native .exe over .cmd/.bat shims on Windows
      const exe = lines.find((p) => /\.exe$/i.test(p));
      return exe || lines[0] || '';
    }
    return execFileSync('/usr/bin/which', [cmdName], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

function resolveCliBinary() {
  const candidates = [];
  if (process.env.AGY_BIN) {
    candidates.push({ name: 'agy', bin: process.env.AGY_BIN });
  }
  const home = os.homedir();

  if (IS_WIN) {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    candidates.push(
      { name: 'agy', bin: path.join(home, '.local', 'bin', 'agy.exe') },
      { name: 'agy', bin: path.join(localAppData, 'Programs', 'Antigravity', 'agy.exe') },
      { name: 'agy', bin: path.join(localAppData, 'Antigravity', 'bin', 'agy.exe') },
      { name: 'agy', bin: path.join(localAppData, 'Antigravity', 'agy.exe') },
      { name: 'agy', bin: path.join(home, '.antigravity', 'bin', 'agy.exe') },
      { name: 'agy', bin: 'agy' },
      { name: 'gemini', bin: path.join(appData, 'npm', 'gemini.cmd') },
      { name: 'gemini', bin: 'gemini' }
    );
  } else {
    candidates.push(
      { name: 'agy', bin: path.join(home, '.local', 'bin', 'agy') },
      { name: 'agy', bin: '/opt/homebrew/bin/agy' },
      { name: 'agy', bin: '/usr/local/bin/agy' },
      { name: 'agy', bin: 'agy' },
      { name: 'gemini', bin: path.join(home, '.local', 'bin', 'gemini') },
      { name: 'gemini', bin: '/opt/homebrew/bin/gemini' },
      { name: 'gemini', bin: '/usr/local/bin/gemini' },
      { name: 'gemini', bin: 'gemini' }
    );
  }

  for (const item of candidates) {
    if (item.bin.includes(path.sep) || item.bin.includes('/')) {
      if (fileExistsExecutable(item.bin)) {
        return item;
      }
    } else {
      const found = findInPath(item.bin);
      if (found) {
        return { name: item.name, bin: found };
      }
    }
  }
  return null;
}

const CLI = resolveCliBinary();

// ---------------------------------------------------------------------------
// Locate Local Speech-to-Text (ASR) Engine for Live Video Audio Translation
// Supports: whisper-cli (whisper.cpp), mlx_whisper, whisper, faster-whisper
// ---------------------------------------------------------------------------

const WHISPER_MODEL_DIR = path.join(CACHE_DIR, 'whisper');
fs.mkdirSync(WHISPER_MODEL_DIR, { recursive: true });

function findWhisperModelFile() {
  if (process.env.WHISPER_MODEL) {
    try {
      if (fs.existsSync(process.env.WHISPER_MODEL) && fs.statSync(process.env.WHISPER_MODEL).isFile()) {
        return process.env.WHISPER_MODEL;
      }
    } catch {}
  }
  const home = os.homedir();
  const searchDirs = [
    WHISPER_MODEL_DIR,
    path.join(home, '.cache', 'whisper'),
    path.join(home, '.local', 'share', 'whisper'),
    '/opt/homebrew/share/whisper-cpp',
    '/usr/local/share/whisper-cpp',
  ];
  // Prefer best speed/accuracy models for Japanese first
  const preferredFiles = [
    'ggml-large-v3-turbo-q5_0.bin',
    'ggml-large-v3-turbo.bin',
    'ggml-small.bin',
    'ggml-medium.bin',
    'ggml-base.bin',
    'ggml-tiny.bin',
  ];
  for (const dir of searchDirs) {
    for (const name of preferredFiles) {
      const full = path.join(dir, name);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch {}
    }
    try {
      if (fs.existsSync(dir)) {
        const anyBin = fs.readdirSync(dir).find((f) => /^ggml-.*\.bin$/i.test(f));
        if (anyBin) return path.join(dir, anyBin);
      }
    } catch {}
  }
  return '';
}

function resolveAsrEngine() {
  const home = os.homedir();

  // 1. Custom env override
  if (process.env.WHISPER_BIN && fileExistsExecutable(process.env.WHISPER_BIN)) {
    return {
      engine: 'whisper-cpp',
      bin: process.env.WHISPER_BIN,
      modelPath: findWhisperModelFile(),
    };
  }

  // 2. whisper.cpp (`whisper-cli` or `whisper-cpp`) — fastest native Metal/CPU binary
  const cppNames = IS_WIN ? ['whisper-cli', 'whisper-cpp', 'main'] : ['whisper-cli', 'whisper-cpp'];
  const cppExtraPaths = IS_WIN
    ? [
        path.join(WHISPER_MODEL_DIR, 'whisper-cli.exe'),
        path.join(home, '.local', 'bin', 'whisper-cli.exe'),
      ]
    : [
        '/opt/homebrew/bin/whisper-cli',
        '/usr/local/bin/whisper-cli',
        path.join(home, '.local', 'bin', 'whisper-cli'),
        '/opt/homebrew/bin/whisper-cpp',
      ];
  for (const p of cppExtraPaths) {
    if (fileExistsExecutable(p)) {
      return { engine: 'whisper-cpp', bin: p, modelPath: findWhisperModelFile() };
    }
  }
  for (const name of cppNames) {
    const found = findInPath(name);
    if (found) {
      return { engine: 'whisper-cpp', bin: found, modelPath: findWhisperModelFile() };
    }
  }

  // 3. mlx_whisper (Apple Silicon)
  const mlxFound = findInPath('mlx_whisper');
  if (mlxFound) {
    return { engine: 'mlx_whisper', bin: mlxFound, modelPath: process.env.MLX_WHISPER_MODEL || 'mlx-community/whisper-small-mlx' };
  }

  // 4. OpenAI whisper CLI
  const pyWhisper = findInPath('whisper');
  if (pyWhisper) {
    return { engine: 'whisper', bin: pyWhisper, modelPath: process.env.WHISPER_MODEL_NAME || 'small' };
  }

  return null;
}

function findWhisperServerBinary() {
  if (process.env.WHISPER_SERVER_BIN && fileExistsExecutable(process.env.WHISPER_SERVER_BIN)) {
    return process.env.WHISPER_SERVER_BIN;
  }
  const home = os.homedir();
  const candidates = IS_WIN
    ? [
        path.join(WHISPER_MODEL_DIR, 'whisper-server.exe'),
        path.join(home, '.local', 'bin', 'whisper-server.exe'),
      ]
    : [
        '/opt/homebrew/bin/whisper-server',
        '/usr/local/bin/whisper-server',
        path.join(home, '.local', 'bin', 'whisper-server'),
      ];
  for (const p of candidates) {
    if (fileExistsExecutable(p)) return p;
  }
  return findInPath('whisper-server') || '';
}

function getAsrStatus() {
  const detected = resolveAsrEngine();
  const serverBin = findWhisperServerBinary();
  if (!detected && !serverBin) {
    return {
      available: false,
      engine: null,
      binaryPath: null,
      serverBinaryPath: null,
      modelPath: '',
      hotServer: false,
      reason: 'MISSING_ENGINE',
      installHint: IS_WIN
        ? 'powershell -ExecutionPolicy Bypass -File .\\install-asr-windows.ps1'
        : './install-asr-macos.sh',
    };
  }
  const modelPath = detected ? detected.modelPath : findWhisperModelFile();
  const engine = serverBin && (!detected || detected.engine === 'whisper-cpp')
    ? 'whisper-server'
    : detected.engine;
  if ((engine === 'whisper-cpp' || engine === 'whisper-server') && !modelPath) {
    return {
      available: false,
      engine,
      binaryPath: detected?.bin || serverBin,
      serverBinaryPath: serverBin || null,
      modelPath: '',
      hotServer: Boolean(serverBin),
      reason: 'MISSING_MODEL',
      installHint: IS_WIN
        ? 'powershell -ExecutionPolicy Bypass -File .\\install-asr-windows.ps1'
        : './install-asr-macos.sh',
    };
  }
  return {
    available: true,
    engine,
    binaryPath: detected?.bin || serverBin,
    serverBinaryPath: serverBin || null,
    modelPath,
    hotServer: Boolean(serverBin && engine === 'whisper-server'),
    reason: 'OK',
    installHint: '',
  };
}

// ---------------------------------------------------------------------------
// Persistent Hot `whisper-server` Manager (keeps model warm in GPU/RAM!)
// ---------------------------------------------------------------------------

let whisperServerProc = null;
let whisperServerReadyPromise = null;
let whisperIdleTimer = null;

function stopWhisperServer() {
  if (whisperIdleTimer) {
    clearTimeout(whisperIdleTimer);
    whisperIdleTimer = null;
  }
  if (whisperServerProc) {
    try {
      whisperServerProc.kill('SIGTERM');
    } catch {}
    whisperServerProc = null;
  }
  whisperServerReadyPromise = null;
}

function resetWhisperIdleTimer() {
  if (whisperIdleTimer) clearTimeout(whisperIdleTimer);
  whisperIdleTimer = setTimeout(() => {
    console.log('[whisper-server] 空闲 10 分钟，自动释放常驻语音模型内存');
    stopWhisperServer();
  }, WHISPER_IDLE_MS);
  whisperIdleTimer.unref?.();
}

function probeWhisperServer() {
  return new Promise((resolve) => {
    const req = http.request(
      { host: HOST, port: WHISPER_SERVER_PORT, path: '/', method: 'GET', timeout: 800 },
      (res) => {
        res.resume();
        resolve(res.statusCode >= 200 && res.statusCode < 500);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

async function ensureWhisperServer(serverBin, modelPath) {
  if (whisperServerProc && !whisperServerProc.killed) {
    if (await probeWhisperServer()) {
      resetWhisperIdleTimer();
      return true;
    }
  }
  if (whisperServerReadyPromise) return whisperServerReadyPromise;

  whisperServerReadyPromise = (async () => {
    if (await probeWhisperServer()) {
      resetWhisperIdleTimer();
      return true;
    }
    console.log(`[whisper-server] 正在后台常驻加载语音模型: ${path.basename(modelPath)} (port ${WHISPER_SERVER_PORT})...`);
    const proc = spawn(
      serverBin,
      [
        '--host', HOST,
        '--port', String(WHISPER_SERVER_PORT),
        '-m', modelPath,
        '-l', 'auto',
        '-nt',
        '-sns',
        '--no-fallback',
        '--inference-path', '/inference',
      ],
      {
        cwd: WORKDIR,
        stdio: ['ignore', 'ignore', 'pipe'],
        windowsHide: true,
      }
    );
    whisperServerProc = proc;
    proc.on('exit', () => {
      if (whisperServerProc === proc) {
        whisperServerProc = null;
        whisperServerReadyPromise = null;
      }
    });

    // Wait up to 25s on first cold Metal shader compile + model load
    for (let i = 0; i < 100; i++) {
      if (!whisperServerProc || proc.exitCode !== null) {
        whisperServerReadyPromise = null;
        return false;
      }
      if (await probeWhisperServer()) {
        console.log('[whisper-server] 常驻模型就绪，后续识别进入毫秒级热推理！');
        resetWhisperIdleTimer();
        return true;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    stopWhisperServer();
    return false;
  })();

  try {
    return await whisperServerReadyPromise;
  } finally {
    whisperServerReadyPromise = null;
  }
}

function callWhisperServerInference(wavBuf, lang) {
  return new Promise((resolve, reject) => {
    const boundary = `----IATWhisper${Date.now().toString(16)}`;
    const fields = [
      `--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${lang}\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\njson\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="temperature"\r\n\r\n0.0\r\n`,
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="clip.wav"\r\nContent-Type: audio/wav\r\n\r\n`,
    ];
    const headBuf = Buffer.from(fields.join(''), 'utf8');
    const tailBuf = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const body = Buffer.concat([headBuf, wavBuf, tailBuf]);

    const req = http.request(
      {
        host: HOST,
        port: WHISPER_SERVER_PORT,
        path: '/inference',
        method: 'POST',
        timeout: 25000,
        headers: {
          'Content-Type': `multipart/form-data; boundary=${boundary}`,
          'Content-Length': body.length,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c.toString('utf8')));
        res.on('end', () => {
          if (res.statusCode < 200 || res.statusCode >= 300) {
            return reject(new Error(`whisper-server HTTP ${res.statusCode}: ${data.slice(0, 120)}`));
          }
          try {
            const parsed = JSON.parse(data);
            resolve(cleanAsrTranscript(parsed.text || ''));
          } catch {
            resolve(cleanAsrTranscript(data));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy();
      reject(new Error('whisper-server 推理超时'));
    });
    req.write(body);
    req.end();
  });
}

// Common Whisper hallucinations on silence/music in Japanese videos
const WHISPER_HALLUCINATION_RE =
  /^(ご視聴ありがとうございました|チャンネル登録|高評価|お疲れ様でした|字幕制作|音楽|拍手|笑い|\[.*\]|\(.*\)|（.*）|♪+|…+|\.+|\s*)$/;

function cleanAsrTranscript(raw) {
  const text = stripAnsi(String(raw || ''))
    .replace(/\[[0-9:.,\s->]+\]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || text.length < 2) return '';
  if (WHISPER_HALLUCINATION_RE.test(text)) return '';
  return text;
}

function runLocalAsr(wavPath, langCode = 'ja') {
  return new Promise((resolve, reject) => {
    const status = getAsrStatus();
    if (!status.available) {
      const err = new Error(
        status.reason === 'MISSING_MODEL'
          ? '已检测到 whisper-cli，但缺少语音模型文件，请运行 ./install-asr-macos.sh 下载日语语音模型。'
          : '未检测到本地语音识别引擎（whisper-cpp），请先在项目目录运行 ./install-asr-macos.sh（Windows 运行 install-asr-windows.ps1）。'
      );
      err.code = 'ASR_NOT_INSTALLED';
      return reject(err);
    }

    const lang = ['ja', 'en', 'ko', 'auto'].includes(langCode) ? langCode : 'ja';
    let args = [];

    if (status.engine === 'whisper-cpp') {
      args = [
        '-m', status.modelPath,
        '-f', wavPath,
        '-l', lang,
        '-nt', // no timestamps
        '-np', // no prints (only transcript on stdout)
        '--no-fallback',
      ];
    } else if (status.engine === 'mlx_whisper') {
      const outDir = path.dirname(wavPath);
      args = [wavPath, '--model', status.modelPath, '--output-format', 'txt', '--output-dir', outDir];
      if (lang !== 'auto') args.push('--language', lang);
    } else {
      const outDir = path.dirname(wavPath);
      args = [wavPath, '--model', status.modelPath, '--output_format', 'txt', '--output_dir', outDir];
      if (lang !== 'auto') args.push('--language', lang);
    }

    const isWinCmdShim = IS_WIN && /\.(cmd|bat)$/i.test(status.binaryPath);
    const child = spawn(status.binaryPath, args, {
      cwd: WORKDIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      shell: isWinCmdShim,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      const err = new Error('本地语音识别超时');
      err.code = 'ASR_TIMEOUT';
      reject(err);
    }, 30000);

    child.stdout.on('data', (c) => (stdout += c.toString('utf8')));
    child.stderr.on('data', (c) => (stderr += c.toString('utf8')));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err.code = 'ASR_ERROR';
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const err = new Error((stderr || stdout || `ASR exited with code ${code}`).trim().slice(0, 300));
        err.code = 'ASR_ERROR';
        return reject(err);
      }

      if (status.engine === 'whisper-cpp') {
        return resolve({ text: cleanAsrTranscript(stdout), engine: status.engine });
      }
      // File-based output for whisper / mlx_whisper
      const txtFile = wavPath.replace(/\.wav$/i, '.txt');
      let transcript = stdout;
      try {
        if (fs.existsSync(txtFile)) {
          transcript = fs.readFileSync(txtFile, 'utf8');
          fs.unlinkSync(txtFile);
        }
      } catch {}
      resolve({ text: cleanAsrTranscript(transcript), engine: status.engine });
    });
  });
}

async function runLocalAsrBuffer(wavBuf, langCode = 'ja') {
  const status = getAsrStatus();
  if (!status.available) {
    const err = new Error(
      status.reason === 'MISSING_MODEL'
        ? '已检测到 whisper，但缺少语音模型文件，请运行 ./install-asr-macos.sh 下载日语语音模型。'
        : '未检测到本地语音识别引擎（whisper-cpp），请先在项目目录运行 ./install-asr-macos.sh（Windows 运行 install-asr-windows.ps1）。'
    );
    err.code = 'ASR_NOT_INSTALLED';
    throw err;
  }

  const lang = ['ja', 'en', 'ko', 'auto'].includes(langCode) ? langCode : 'ja';

  // Prefer persistent hot whisper-server (0.15~0.35s per clip!) when available and not overridden by WHISPER_BIN
  if (status.hotServer && status.serverBinaryPath && !process.env.WHISPER_BIN) {
    try {
      const ready = await ensureWhisperServer(status.serverBinaryPath, status.modelPath);
      if (ready) {
        resetWhisperIdleTimer();
        const text = await callWhisperServerInference(wavBuf, lang);
        return { text, engine: 'whisper-server' };
      }
    } catch (err) {
      console.warn('[whisper-server] 热推理回退到 whisper-cli:', err.message);
    }
  }

  const wavPath = path.join(WORKDIR, `asr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.wav`);
  fs.writeFileSync(wavPath, wavBuf);
  try {
    return await runLocalAsr(wavPath, lang);
  } finally {
    try {
      if (fs.existsSync(wavPath)) fs.unlinkSync(wavPath);
    } catch {}
  }
}

async function asrOnlyAudio(options) {
  const start = Date.now();
  const audioBase64 = String(options.audioBase64 || '');
  if (!audioBase64) {
    const err = new Error('Missing audioBase64');
    err.statusCode = 400;
    throw err;
  }
  const lang = options.sourceLang || 'ja';
  const wavBuf = Buffer.from(audioBase64, 'base64');
  if (wavBuf.length < 2000 || wavBuf.length > 8 * 1024 * 1024) {
    return { ok: true, original: '', skipped: true, asrMs: Date.now() - start };
  }
  const { text: original, engine: asrEngine } = await runLocalAsrBuffer(wavBuf, lang);
  const asrMs = Date.now() - start;
  if (original) {
    console.log(`[asr-only] ${asrEngine}(${asrMs}ms) | "${original.slice(0, 40)}"`);
  }
  return { ok: true, original, asrEngine, asrMs };
}

async function asrAndTranslateAudio(options) {
  const start = Date.now();
  const audioBase64 = String(options.audioBase64 || '');
  if (!audioBase64) {
    const err = new Error('Missing audioBase64');
    err.statusCode = 400;
    throw err;
  }

  const lang = options.sourceLang || 'ja';
  const wavBuf = Buffer.from(audioBase64, 'base64');
  if (wavBuf.length < 2000 || wavBuf.length > 8 * 1024 * 1024) {
    return { ok: true, original: '', translated: '', skipped: true, durationMs: Date.now() - start };
  }

  const asrStart = Date.now();
  const { text: original, engine: asrEngine } = await runLocalAsrBuffer(wavBuf, lang);
  const asrMs = Date.now() - asrStart;

  if (!original) {
    return { ok: true, original: '', translated: '', asrEngine, asrMs, durationMs: Date.now() - start };
  }

  const langLabel =
    lang === 'ja' ? '日语（视频口语字幕）' : lang === 'ko' ? '韩语（视频字幕）' : lang === 'en' ? '英语（视频字幕）' : 'auto';

  const trStart = Date.now();
  const tr = await translateBatch([{ id: '0', text: original }], {
    targetLang: '简体中文',
    sourceLang: langLabel,
    style: 'subtitle',
    model: options.model || 'auto-fast',
    effort: options.effort || 'low',
    contextTitle: options.contextTitle || '',
    prevContext: options.prevContext || '',
    glossary: options.glossary || '',
  });
  const translateMs = Date.now() - trStart;
  const translated = tr.results[0]?.text || '';
  console.log(`[asr-live] ${asrEngine}(${asrMs}ms) + agy(${translateMs}ms) | "${original.slice(0, 28)}" -> "${translated.slice(0, 28)}"`);

  return {
    ok: true,
    original,
    translated,
    asrEngine,
    asrMs,
    translateMs,
    durationMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// Auto-detect OS System Proxy (macOS scutil & Windows Internet Settings)
// so `agy` matches the proxy used by Antigravity desktop app
// ---------------------------------------------------------------------------

function parseScutilProxy(output) {
  const get = (key) => {
    const m = output.match(new RegExp(`\\b${key}\\s*:\\s*([^\\n]+)`));
    return m ? m[1].trim() : '';
  };

  const env = {};
  if (get('HTTPSEnable') === '1' && get('HTTPSProxy') && get('HTTPSPort')) {
    const url = `http://${get('HTTPSProxy')}:${get('HTTPSPort')}`;
    env.HTTPS_PROXY = url;
    env.https_proxy = url;
  }
  if (get('HTTPEnable') === '1' && get('HTTPProxy') && get('HTTPPort')) {
    const url = `http://${get('HTTPProxy')}:${get('HTTPPort')}`;
    env.HTTP_PROXY = url;
    env.http_proxy = url;
    if (!env.HTTPS_PROXY) {
      env.HTTPS_PROXY = url;
      env.https_proxy = url;
    }
  }
  if (!env.HTTPS_PROXY && get('SOCKSEnable') === '1' && get('SOCKSProxy') && get('SOCKSPort')) {
    const url = `socks5://${get('SOCKSProxy')}:${get('SOCKSPort')}`;
    env.ALL_PROXY = url;
    env.all_proxy = url;
    env.HTTPS_PROXY = url;
    env.https_proxy = url;
  }
  return env;
}

function normalizeProxyAddress(addr, defaultScheme = 'http') {
  const cleaned = String(addr || '').trim();
  if (!cleaned) return '';
  if (/^[a-z0-9+.-]+:\/\//i.test(cleaned)) return cleaned;
  return `${defaultScheme}://${cleaned}`;
}

function parseWindowsRegistryProxy(regOutput) {
  const text = String(regOutput || '');
  const enableMatch = text.match(/ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i);
  if (!enableMatch || parseInt(enableMatch[1], 16) !== 1) {
    return {};
  }

  const serverMatch = text.match(/ProxyServer\s+REG_SZ\s+([^\r\n]+)/i);
  if (!serverMatch) return {};
  const raw = serverMatch[1].trim();
  if (!raw) return {};

  const env = {};
  if (raw.includes('=')) {
    const pairs = raw.split(';').map((s) => s.trim()).filter(Boolean);
    for (const pair of pairs) {
      const idx = pair.indexOf('=');
      if (idx <= 0) continue;
      const proto = pair.slice(0, idx).trim().toLowerCase();
      const val = pair.slice(idx + 1).trim();
      if (!val) continue;
      if (proto === 'https') {
        const url = normalizeProxyAddress(val, 'http');
        env.HTTPS_PROXY = url;
        env.https_proxy = url;
      } else if (proto === 'http') {
        const url = normalizeProxyAddress(val, 'http');
        env.HTTP_PROXY = url;
        env.http_proxy = url;
      } else if (proto === 'socks' || proto === 'socks5') {
        const url = normalizeProxyAddress(val, 'socks5');
        env.ALL_PROXY = url;
        env.all_proxy = url;
      }
    }
    if (!env.HTTPS_PROXY && env.HTTP_PROXY) {
      env.HTTPS_PROXY = env.HTTP_PROXY;
      env.https_proxy = env.HTTP_PROXY;
    }
    if (!env.HTTPS_PROXY && env.ALL_PROXY) {
      env.HTTPS_PROXY = env.ALL_PROXY;
      env.https_proxy = env.ALL_PROXY;
    }
  } else {
    const url = normalizeProxyAddress(raw, 'http');
    env.HTTP_PROXY = url;
    env.http_proxy = url;
    env.HTTPS_PROXY = url;
    env.https_proxy = url;
  }
  return env;
}

function getProxyEnv() {
  if (
    process.env.HTTPS_PROXY ||
    process.env.https_proxy ||
    process.env.ALL_PROXY ||
    process.env.all_proxy
  ) {
    return {};
  }
  if (process.platform === 'darwin') {
    try {
      const out = execFileSync('/usr/sbin/scutil', ['--proxy'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      });
      return parseScutilProxy(out);
    } catch {
      return {};
    }
  }
  if (IS_WIN) {
    try {
      const out = execFileSync(
        'reg.exe',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 2000,
          windowsHide: true,
        }
      );
      return parseWindowsRegistryProxy(out);
    } catch {
      return {};
    }
  }
  return {};
}

function buildChildEnv() {
  return {
    ...getProxyEnv(),
    ...process.env,
    NO_COLOR: '1',
  };
}

// ---------------------------------------------------------------------------
// Persistent LRU Cache
// ---------------------------------------------------------------------------

class TranslationCache {
  constructor(maxSize, filePath) {
    this.maxSize = maxSize;
    this.filePath = filePath;
    this.map = new Map();
    this.dirty = false;
    this.saveTimer = null;
    this.load();
  }

  makeKey(text, targetLang, style, model) {
    return crypto
      .createHash('sha256')
      .update(`${targetLang}|${style}|${model || 'default'}|${text}`)
      .digest('hex')
      .slice(0, 24);
  }

  get(key) {
    if (!this.map.has(key)) return undefined;
    const val = this.map.get(key);
    this.map.delete(key);
    this.map.set(key, val);
    return val;
  }

  set(key, val) {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, val);
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
    }
    this.scheduleSave();
  }

  clear() {
    this.map.clear();
    this.dirty = true;
    this.saveSync();
  }

  get size() {
    return this.map.size;
  }

  load() {
    try {
      if (!fs.existsSync(this.filePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      if (Array.isArray(raw)) {
        for (const [k, v] of raw.slice(-this.maxSize)) {
          if (typeof k === 'string' && typeof v === 'string') {
            this.map.set(k, v);
          }
        }
      }
    } catch {
      // Ignore corrupt cache file
    }
  }

  scheduleSave() {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveSync();
    }, 3000);
  }

  saveSync() {
    if (!this.dirty) return;
    this.dirty = false;
    try {
      const entries = Array.from(this.map.entries());
      fs.writeFileSync(this.filePath, JSON.stringify(entries), 'utf8');
    } catch {
      // Best-effort persistence
    }
  }
}

const cache = new TranslationCache(MAX_CACHE_ENTRIES, CACHE_FILE);

// ---------------------------------------------------------------------------
// Concurrency Limiter & In-Flight Deduplication
// ---------------------------------------------------------------------------

let activeJobs = 0;
const jobQueue = [];
const inFlightItems = new Map();

function runWithLimit(fn) {
  return new Promise((resolve, reject) => {
    const execute = () => {
      activeJobs += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          activeJobs -= 1;
          if (jobQueue.length > 0) {
            const next = jobQueue.shift();
            next();
          }
        });
    };

    if (activeJobs < MAX_CONCURRENCY) {
      execute();
    } else {
      jobQueue.push(execute);
    }
  });
}

// ---------------------------------------------------------------------------
// Style Prompts
// ---------------------------------------------------------------------------

const STYLE_INSTRUCTIONS = {
  natural:
    '翻译成地道、流畅、自然易读的简体中文，准确传达原意与语气，不生硬直译。',
  tech:
    '翻译成专业清晰的技术文档风格简体中文。保留常见的英文专业术语、API 名称、命令行、库名与专有名词（如 React、Docker、Kubernetes、HTTP 等），必要时仅意译解释性内容。',
  academic:
    '翻译成严谨、客观、逻辑严密的学术论文风格简体中文，用词准确规范。',
  casual:
    '翻译成轻松、口语化、像中文母语者在社交平台交流一样自然的简体中文。',
  subtitle:
    '你是专业影视与视频字幕组译员。请将视频字幕（可能是日语、英语、韩语等）翻译成简短、自然、口语化、适合屏幕快速阅读的简体中文字幕。日语字幕请特别注意结合上文补全省略的主语，地道意译口语词/敬语/感叹词（如 やばい、なるほど、お疲れ様、しょうがない 等），不要加括号解释或多余标点。',
};

function parseGlossaryLines(glossaryText) {
  const entries = [];
  for (const rawLine of String(glossaryText || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sep = line.includes('=') ? '=' : line.includes('->') ? '->' : line.includes('：') ? '：' : ':';
    const idx = line.indexOf(sep);
    if (idx <= 0) continue;
    const src = line.slice(0, idx).trim();
    const dst = line.slice(idx + sep.length).trim();
    if (src && dst) entries.push(`${src} => ${dst}`);
  }
  return entries.slice(0, 60);
}

function buildPrompt(items, options) {
  const targetLang = options.targetLang || '简体中文';
  const isToEnglish = /^en|english/i.test(targetLang);
  const styleDesc = isToEnglish
    ? 'Translate into natural, idiomatic, clear English suitable for developer comments, emails, or social posts.'
    : STYLE_INSTRUCTIONS[options.style] || STYLE_INSTRUCTIONS.natural;
  const contextLine = options.contextTitle
    ? `当前网页/视频标题（仅供理解语境，无需翻译标题本身）：${options.contextTitle.slice(0, 120)}`
    : '';
  const prevContextLine = options.prevContext
    ? `前一句字幕上文（仅供结合语境、补全日语/口语省略主语，无需重复翻译上文）：${String(options.prevContext).slice(0, 200)}`
    : '';
  const sourceHintLine =
    options.sourceLang && options.sourceLang !== 'auto'
      ? `原文语言提示：${options.sourceLang}`
      : '';

  const glossaryEntries = parseGlossaryLines(options.glossary);
  const glossaryBlock =
    glossaryEntries.length > 0
      ? `用户自定义术语表（请严格遵守以下对应译法）：\n${glossaryEntries.join('\n')}`
      : '';

  const payloadObj = {};
  for (const it of items) {
    payloadObj[String(it.id)] = String(it.text);
  }
  const payloadJson = JSON.stringify(payloadObj, null, 2);

  const fullPrompt = [
    `你是一个专业网页沉浸式翻译引擎。请将下面待翻译 JSON 对象中的每一条文本翻译为${targetLang}。`,
    styleDesc,
    sourceHintLine,
    contextLine,
    prevContextLine,
    glossaryBlock,
    '严格要求：',
    `1. 只输出一个合法的 JSON 对象，保持与输入完全相同的 key（id 字符串），value 为对应的${targetLang}译文（字符串）。`,
    '2. 不要输出任何解释、开场白、注释或 Markdown 代码块包裹，不要调用任何工具。',
    '3. 保留行内代码占位符（如 [[0]]、[[1]]）、数字、URL 与变量名原样不变。',
    '4. 如果文本中包含成对的超链接标记 [[L0]]...[[/L0]]，请翻译标记内部的文字，并完整保留 [[L0]] 与 [[/L0]] 成对包裹对应译文。',
    isToEnglish
      ? '5. 如果某条本身已经是自然流畅的英文，直接原样返回该文本。'
      : '5. 如果某条本身已经是简体中文，直接原样返回该文本。',
    '',
    '<INPUT_JSON>',
    payloadJson,
    '</INPUT_JSON>',
  ]
    .filter((line) => line !== undefined && line !== '')
    .join('\n');

  return { fullPrompt };
}

// ---------------------------------------------------------------------------
// Invoke `agy` CLI
// ---------------------------------------------------------------------------

function detectAuthError(text) {
  const lower = String(text || '').toLowerCase();
  return (
    lower.includes('please sign in') ||
    lower.includes('authentication required') ||
    lower.includes('not authenticated') ||
    lower.includes('launch the cli without arguments to sign in') ||
    lower.includes('login required')
  );
}

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

function invokeCli({ fullPrompt, model, effort }) {
  return new Promise((resolve, reject) => {
    if (!CLI) {
      const err = new Error(
        '未找到本地 agy（Antigravity CLI）或 gemini 命令，请确认已安装 agy。'
      );
      err.code = 'CLI_NOT_FOUND';
      return reject(err);
    }

    const args = [];
    if (CLI.name === 'agy') {
      args.push('--disable-slash-commands', '--output-format', 'text');
      const hasExplicitModel = Boolean(model && model !== 'default');
      // `agy` model IDs like `gemini-helium-high` / `gemini-helium-low` already bake
      // the effort level into the model name and conflict with a separate `--effort` flag.
      const modelHasEmbeddedEffort =
        hasExplicitModel && /(?:[-_\s(])(low|medium|high|xhigh)\)?$/i.test(model);

      if (!modelHasEmbeddedEffort) {
        if (effort && ['low', 'medium', 'high'].includes(effort)) {
          args.push('--effort', effort);
        } else {
          args.push('--effort', 'low');
        }
      }
      if (hasExplicitModel) {
        args.push('--model', model);
      }
      // Pass the complete prompt directly via --print (does not rely on stdin piping)
      args.push('--print', fullPrompt);
    } else {
      // Fallback for @google/gemini-cli
      args.push('-p', fullPrompt);
      if (model && model !== 'default') {
        args.push('-m', model);
      }
    }

    const isWinCmdShim = IS_WIN && /\.(cmd|bat)$/i.test(CLI.bin);
    const child = spawn(CLI.bin, args, {
      cwd: WORKDIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildChildEnv(),
      windowsHide: true,
      shell: isWinCmdShim,
    });

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      const err = new Error('本地 AI 翻译超时，请稍后重试或减小单批段落数。');
      err.code = 'TIMEOUT';
      reject(err);
    }, REQUEST_TIMEOUT_MS);

    const abortIfAuthRequired = () => {
      if (settled) return;
      if (detectAuthError(`${stdout}\n${stderr}`)) {
        settled = true;
        clearTimeout(timer);
        child.kill('SIGTERM');
        setTimeout(() => child.kill('SIGKILL'), 1000).unref();
        const err = new Error(
          '本地 agy CLI 尚未登录。请先在终端执行一次 `agy` 完成 Google 账号登录授权，然后再使用翻译。'
        );
        err.code = 'AUTH_REQUIRED';
        reject(err);
      }
    };

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      abortIfAuthRequired();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      abortIfAuthRequired();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      err.code = 'SPAWN_ERROR';
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);

      const combined = `${stdout}\n${stderr}`;
      if (detectAuthError(combined)) {
        const err = new Error(
          '本地 agy CLI 尚未登录。请先在终端执行一次 `agy` 完成 Google 账号登录授权，然后再使用翻译。'
        );
        err.code = 'AUTH_REQUIRED';
        return reject(err);
      }

      if (code !== 0) {
        const msg = (stderr || stdout || `CLI exited with code ${code}`).trim();
        if (/not currently available in your location|unsupported location|not eligible for antigravity/i.test(msg)) {
          const err = new Error(
            '当前代理节点地区不支持 Antigravity（常见如香港节点），请将代理切换至美国 / 日本 / 新加坡 / 台湾节点后重试。'
          );
          err.code = 'REGION_UNSUPPORTED';
          return reject(err);
        }
        if (/EOF|connection reset|i\/o timeout|loadCodeAssist/i.test(msg)) {
          const err = new Error(
            '连接 Google 服务中断 (EOF)，请确认代理软件已开启系统代理 / TUN 模式，或在终端设置 HTTPS_PROXY。'
          );
          err.code = 'NETWORK_ERROR';
          return reject(err);
        }
        const err = new Error(msg.slice(0, 400));
        err.code = 'CLI_ERROR';
        return reject(err);
      }

      resolve(stripAnsi(stdout).trim());
    });
  });
}

// ---------------------------------------------------------------------------
// Robust JSON Parser for LLM Output
// ---------------------------------------------------------------------------

function extractJsonObject(rawText) {
  const cleaned = String(rawText || '').trim();
  if (!cleaned) return null;

  // 1. Direct parse
  try {
    const parsed = JSON.parse(cleaned);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    // Continue
  }

  // 2. Markdown code fence ```json ... ```
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch) {
    try {
      const parsed = JSON.parse(fenceMatch[1].trim());
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Continue
    }
  }

  // 3. First outermost { ... } or [ ... ]
  const firstBrace = cleaned.indexOf('{');
  const lastBrace = cleaned.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // Continue
    }
  }

  const firstBracket = cleaned.indexOf('[');
  const lastBracket = cleaned.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    try {
      const parsed = JSON.parse(cleaned.slice(firstBracket, lastBracket + 1));
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Continue
    }
  }

  return null;
}

function normalizeParsedTranslations(parsed, items) {
  const map = new Map();
  if (!parsed) return map;

  if (Array.isArray(parsed)) {
    for (let i = 0; i < parsed.length; i++) {
      const entry = parsed[i];
      if (typeof entry === 'string' && items[i]) {
        map.set(String(items[i].id), entry);
      } else if (entry && typeof entry === 'object') {
        const id = entry.id !== undefined ? String(entry.id) : items[i] && String(items[i].id);
        const text = entry.translation ?? entry.text ?? entry.zh ?? entry.result;
        if (id && typeof text === 'string') {
          map.set(id, text);
        }
      }
    }
  } else if (typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') {
        map.set(String(k), v);
      } else if (v && typeof v === 'object') {
        const text = v.translation ?? v.text ?? v.zh ?? v.result;
        if (typeof text === 'string') {
          map.set(String(k), text);
        }
      }
    }
  }
  return map;
}

// ---------------------------------------------------------------------------
// Core Translation Orchestrator & Runtime Stats
// ---------------------------------------------------------------------------

const stats = {
  totalTranslated: 0,
  cacheHits: 0,
  lastDurationMs: 0,
};

function pickFastModel(models) {
  if (!Array.isArray(models) || models.length === 0) return '';
  const preferences = [
    /helium.*low/i,
    /helium.*medium/i,
    /^((?!high|xhigh).)*helium/i,
    /hydrogen.*low/i,
    /hydrogen.*medium/i,
    /^((?!high|xhigh).)*hydrogen/i,
    /helium/i,
    /hydrogen/i,
    /flash/i,
  ];
  for (const re of preferences) {
    const found = models.find((m) => re.test(m));
    if (found) return found;
  }
  return '';
}

async function resolveEffectiveModel(requestedModel) {
  if (!requestedModel || requestedModel === 'default') return 'default';
  if (requestedModel === 'auto-fast') {
    const info = await checkModelsAndAuth(false);
    return pickFastModel(info.models) || 'default';
  }
  return requestedModel;
}

async function translateBatch(items, options) {
  const start = Date.now();
  const targetLang = options.targetLang || '简体中文';
  const style = options.style || 'natural';
  const effectiveModel = await resolveEffectiveModel(options.model || 'default');
  const effort = options.effort || 'low';
  const contextTitle = options.contextTitle || '';
  const prevContext = String(options.prevContext || '').trim().slice(0, 200);
  const sourceLang = String(options.sourceLang || 'auto').trim();
  const glossary = String(options.glossary || '').trim();
  const glossaryHash = glossary
    ? crypto.createHash('sha1').update(glossary).digest('hex').slice(0, 8)
    : '';

  const results = new Array(items.length);
  const missing = [];
  const pendingPromises = [];

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const id = String(item.id ?? i);
    const text = String(item.text ?? '').trim();

    if (!text) {
      results[i] = { id, text: '', cached: true };
      continue;
    }

    const key = cache.makeKey(text, targetLang, `${style}|${sourceLang}|${glossaryHash}`, effectiveModel);
    const cachedVal = cache.get(key);
    if (cachedVal !== undefined) {
      stats.cacheHits += 1;
      stats.totalTranslated += 1;
      results[i] = { id, text: cachedVal, cached: true };
      continue;
    }

    if (inFlightItems.has(key)) {
      const idx = i;
      pendingPromises.push(
        inFlightItems.get(key).then((translated) => {
          results[idx] = { id, text: translated, cached: true };
        })
      );
      continue;
    }

    missing.push({ index: i, id, text, key });
  }

  if (missing.length > 0) {
    // Register in-flight resolvers for deduplication
    const resolvers = new Map();
    for (const m of missing) {
      let resFn;
      let rejFn;
      const p = new Promise((r, j) => {
        resFn = r;
        rejFn = j;
      });
      inFlightItems.set(m.key, p);
      resolvers.set(m.key, { resolve: resFn, reject: rejFn });
    }

    try {
      const { translatedMap, rawOutput } = await runWithLimit(async () => {
        const { fullPrompt } = buildPrompt(missing, {
          targetLang,
          style,
          sourceLang,
          contextTitle,
          prevContext,
          glossary,
        });
        const raw = await invokeCli({ fullPrompt, model: effectiveModel, effort });
        const parsed = extractJsonObject(raw);
        const map = normalizeParsedTranslations(parsed, missing);

        // If single item and model returned plain text without JSON wrapper, accept it directly
        if (map.size === 0 && missing.length === 1 && raw) {
          map.set(missing[0].id, raw.replace(/^```[\s\S]*?\n|```$/g, '').trim());
        }
        return { translatedMap: map, rawOutput: raw };
      });

      if (translatedMap.size === 0) {
        const preview = String(rawOutput || '(空输出)').replace(/\s+/g, ' ').slice(0, 180);
        console.error(`[parse-error] agy 未返回预期译文 JSON，原始输出: ${preview}`);
        const err = new Error(`AI 返回内容未能解析为译文：${preview}`);
        err.code = 'PARSE_ERROR';
        throw err;
      }

      let matchedCount = 0;
      for (const m of missing) {
        const translated = translatedMap.get(m.id);
        if (typeof translated === 'string' && translated.length > 0) {
          matchedCount += 1;
          stats.totalTranslated += 1;
          cache.set(m.key, translated);
          results[m.index] = { id: m.id, text: translated, cached: false };
          resolvers.get(m.key).resolve(translated);
        } else {
          results[m.index] = { id: m.id, text: '', cached: false, missing: true };
          resolvers.get(m.key).resolve('');
        }
        inFlightItems.delete(m.key);
      }

      const elapsed = Date.now() - start;
      stats.lastDurationMs = elapsed;
      console.log(
        `[translate] 模型=${effectiveModel} 请求=${items.length} 命中缓存=${items.length - missing.length} 新译=${matchedCount}/${missing.length} 耗时=${elapsed}ms`
      );
    } catch (err) {
      for (const m of missing) {
        inFlightItems.delete(m.key);
        resolvers.get(m.key).reject(err);
      }
      throw err;
    }
  }

  if (pendingPromises.length > 0) {
    await Promise.all(pendingPromises);
  }

  return {
    results,
    modelUsed: effectiveModel,
    durationMs: Date.now() - start,
  };
}

// ---------------------------------------------------------------------------
// English Learning Lookup (`/study`) — Word/Phrase Card & Sentence Breakdown
// ---------------------------------------------------------------------------

function isJapaneseText(text) {
  return /[\u3040-\u30ff]/.test(String(text || ''));
}

function isWordOrShortPhrase(text) {
  const cleaned = String(text || '').trim();
  if (!cleaned || cleaned.length > 48) return false;
  if (/[.!?。！？\n]/.test(cleaned)) return false;
  if (isJapaneseText(cleaned)) {
    return cleaned.length <= 14;
  }
  const words = cleaned.split(/\s+/).filter(Boolean);
  return words.length >= 1 && words.length <= 4;
}

function buildStudyPrompt({ text, contextSentence, contextTitle, mode, lang }) {
  const ctxLines = [];
  if (contextTitle) ctxLines.push(`网页标题：${contextTitle.slice(0, 100)}`);
  if (contextSentence) ctxLines.push(`所在原句：${contextSentence.slice(0, 320)}`);
  const ctxBlock = ctxLines.length > 0 ? `${ctxLines.join('\n')}\n` : '';

  if (lang === 'ja') {
    if (mode === 'word') {
      return [
        '你是一位专业、精炼的日语学习导师。请针对下面选中的日语单词或短语，输出一份用于日语学习的 JSON 对象。',
        ctxBlock.trim(),
        `目标日语词/短语：${text}`,
        '',
        '严格要求：只输出一个合法 JSON 对象，不要解释、不要 Markdown 代码块、不要调用任何工具。字段如下：',
        '{',
        '  "mode": "word",',
        '  "lang": "ja",',
        '  "word": "词典原形（若是变形请给原形并在 memoryTip 说明当前变形）",',
        '  "phonetic": "平假名读音与罗马音（如 だいじょうぶ · daijōbu）",',
        '  "pos": "词性及级别（如 形容动词 · N5 或 五段动词 · N3）",',
        '  "contextMeaning": "在当前所在原句中的精准中文释义（1句话以内）",',
        '  "commonMeanings": ["常见核心释义1", "常见核心释义2"],',
        '  "memoryTip": "动词/形容词变形拆解、汉字联想或口语用法要点（1句话）",',
        '  "collocations": ["常用搭配1 - 中文", "常用搭配2 - 中文"],',
        '  "examples": [{"en": "自然简短日语例句（带假名更佳）", "zh": "自然中文翻译"}]',
        '}',
      ]
        .filter((l) => l !== undefined)
        .join('\n');
    }

    return [
      '你是一位专业、精炼的日语精读老师。请解析下面选中的日语句子，输出一份用于日语学习的 JSON 对象。',
      ctxBlock.trim(),
      `选中日语：${text}`,
      '',
      '严格要求：只输出一个合法 JSON 对象，不要解释、不要 Markdown 代码块、不要调用任何工具。字段如下：',
      '{',
      '  "mode": "sentence",',
      '  "lang": "ja",',
      '  "translation": "地道自然的简体中文翻译",',
      '  "keyVocab": [',
      '    {"word": "核心日语词或惯用表达", "phonetic": "平假名读音", "meaning": "在本句中的简明中文释义"}',
      '  ],',
      '  "grammarTip": "1~2句极简日语语法、助词、敬语或口语省略点拨"',
      '}',
    ]
      .filter((l) => l !== undefined)
      .join('\n');
  }

  if (mode === 'word') {
    return [
      '你是一位专业、精炼的英语学习导师。请针对下面选中的英文单词或短语，输出一份用于英语学习的 JSON 对象。',
      ctxBlock.trim(),
      `目标词/短语：${text}`,
      '',
      '严格要求：只输出一个合法 JSON 对象，不要解释、不要 Markdown 代码块、不要调用任何工具。字段如下：',
      '{',
      '  "mode": "word",',
      '  "lang": "en",',
      '  "word": "规范词形或短语（如原词即可）",',
      '  "phonetic": "国际音标（如 /ˈfrɪk.ʃən/，短语可写核心词音标）",',
      '  "pos": "当前语境词性（如 n. / v. / adj. / adv. / phrase）",',
      '  "contextMeaning": "在当前所在原句中的精准中文释义（1句话以内，最贴合语境）",',
      '  "commonMeanings": ["常见核心释义1（带词性）", "常见核心释义2"],',
      '  "memoryTip": "极简词根词缀拆解或记忆联想（1句话，短语写结构拆解）",',
      '  "collocations": ["常用搭配1 - 中文", "常用搭配2 - 中文"],',
      '  "examples": [{"en": "地道简短英文例句", "zh": "自然中文翻译"}]',
      '}',
    ]
      .filter((l) => l !== undefined)
      .join('\n');
  }

  return [
    '你是一位专业、精炼的英语精读老师。请解析下面选中的英文句子/片段，输出一份用于英语学习的 JSON 对象。',
    ctxBlock.trim(),
    `选中英文：${text}`,
    '',
    '严格要求：只输出一个合法 JSON 对象，不要解释、不要 Markdown 代码块、不要调用任何工具。字段如下：',
    '{',
    '  "mode": "sentence",',
    '  "lang": "en",',
    '  "translation": "地道自然的简体中文翻译",',
    '  "keyVocab": [',
    '    {"word": "核心生词或地道短语", "phonetic": "/音标/", "meaning": "在本句中的简明中文释义"}',
    '  ],',
    '  "grammarTip": "1~2句极简句式/语法/地道表达亮点点拨（无明显难点可写核心表达亮点）"',
    '}',
    '注意：keyVocab 精选 2~4 个最值得学习的词或短语即可。',
  ]
    .filter((l) => l !== undefined)
    .join('\n');
}

async function studySelection(options) {
  const start = Date.now();
  const text = String(options.text || '').trim();
  const contextSentence = String(options.contextSentence || '').trim().slice(0, 320);
  const contextTitle = String(options.contextTitle || '').trim().slice(0, 100);
  const lang = options.lang === 'ja' || isJapaneseText(text) ? 'ja' : 'en';
  const mode = isWordOrShortPhrase(text) ? 'word' : 'sentence';
  const effectiveModel = await resolveEffectiveModel(options.model || 'auto-fast');
  const effort = options.effort || 'low';

  const cacheKey = cache.makeKey(
    `${text}|${contextSentence.slice(0, 120)}`,
    `study:${lang}:${mode}`,
    `${lang}-zh`,
    effectiveModel
  );
  const cachedRaw = cache.get(cacheKey);
  if (cachedRaw !== undefined) {
    try {
      const card = JSON.parse(cachedRaw);
      stats.cacheHits += 1;
      stats.totalTranslated += 1;
      return { ok: true, card, cached: true, modelUsed: effectiveModel, durationMs: Date.now() - start };
    } catch {
      // Ignore corrupt cached JSON
    }
  }

  const card = await runWithLimit(async () => {
    const fullPrompt = buildStudyPrompt({ text, contextSentence, contextTitle, mode, lang });
    const raw = await invokeCli({ fullPrompt, model: effectiveModel, effort });
    const parsed = extractJsonObject(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const preview = String(raw || '(空输出)').replace(/\s+/g, ' ').slice(0, 180);
      const err = new Error(`外语精学解析失败：${preview}`);
      err.code = 'PARSE_ERROR';
      throw err;
    }
    return {
      mode: parsed.mode === 'sentence' || mode === 'sentence' ? 'sentence' : 'word',
      lang: parsed.lang === 'ja' || lang === 'ja' ? 'ja' : 'en',
      word: String(parsed.word || text),
      phonetic: String(parsed.phonetic || ''),
      pos: String(parsed.pos || ''),
      contextMeaning: String(parsed.contextMeaning || parsed.translation || ''),
      commonMeanings: Array.isArray(parsed.commonMeanings)
        ? parsed.commonMeanings.map(String).slice(0, 4)
        : [],
      memoryTip: String(parsed.memoryTip || ''),
      collocations: Array.isArray(parsed.collocations)
        ? parsed.collocations.map(String).slice(0, 4)
        : [],
      examples: Array.isArray(parsed.examples)
        ? parsed.examples
            .filter((e) => e && e.en)
            .slice(0, 2)
            .map((e) => ({ en: String(e.en), zh: String(e.zh || '') }))
        : [],
      translation: String(parsed.translation || parsed.contextMeaning || ''),
      keyVocab: Array.isArray(parsed.keyVocab)
        ? parsed.keyVocab
            .filter((v) => v && v.word)
            .slice(0, 5)
            .map((v) => ({
              word: String(v.word),
              phonetic: String(v.phonetic || ''),
              meaning: String(v.meaning || ''),
            }))
        : [],
      grammarTip: String(parsed.grammarTip || ''),
    };
  });

  stats.totalTranslated += 1;
  const elapsed = Date.now() - start;
  stats.lastDurationMs = elapsed;
  cache.set(cacheKey, JSON.stringify(card));
  console.log(`[study] lang=${card.lang} mode=${card.mode} 模型=${effectiveModel} 词句="${text.slice(0, 32)}" 耗时=${elapsed}ms`);

  return {
    ok: true,
    card,
    cached: false,
    modelUsed: effectiveModel,
    durationMs: elapsed,
  };
}

async function extractArticleVocab(options) {
  const start = Date.now();
  const articleText = String(options.articleText || '').trim().slice(0, 6000);
  const contextTitle = String(options.contextTitle || '').trim().slice(0, 120);
  const count = Math.max(4, Math.min(15, Number(options.count) || 10));
  const effectiveModel = await resolveEffectiveModel(options.model || 'auto-fast');
  const effort = options.effort || 'low';

  const cacheKey = cache.makeKey(
    `${contextTitle}|${articleText.slice(0, 1500)}|${articleText.length}`,
    `extract-vocab:${count}`,
    'en-zh',
    effectiveModel
  );
  const cachedRaw = cache.get(cacheKey);
  if (cachedRaw !== undefined) {
    try {
      const parsed = JSON.parse(cachedRaw);
      stats.cacheHits += 1;
      return { ok: true, ...parsed, cached: true, modelUsed: effectiveModel, durationMs: Date.now() - start };
    } catch {
      // Ignore corrupt cache
    }
  }

  const fullPrompt = [
    `你是一位资深英语阅读导师。请精读下面这篇英文文章，为中高阶英语学习者提炼核心导读和 ${count} 个最值得学习的难词、高级词汇或地道表达（跳过常见基础词）。`,
    contextTitle ? `文章标题：${contextTitle}` : '',
    '',
    '严格要求：只输出一个合法 JSON 对象，不要解释、不要 Markdown 代码块、不要调用任何工具。格式如下：',
    '{',
    '  "summary": "用 1~2 句精炼简体中文总结本文核心观点",',
    '  "items": [',
    '    {',
    '      "word": "原文中直接出现的英文单词或短语（保持原文词形以便定位高亮）",',
    '      "phonetic": "/国际音标/",',
    '      "pos": "词性（如 n. / v. / adj. / phrase）",',
    '      "meaning": "在本文语境中的精准中文释义",',
    '      "memoryTip": "极简词根/搭配助记（1句话）",',
    '      "contextSentence": "原文包含该词的一句简短原句"',
    '    }',
    '  ]',
    '}',
    '',
    '<ARTICLE>',
    articleText,
    '</ARTICLE>',
  ]
    .filter((l) => l !== undefined)
    .join('\n');

  const data = await runWithLimit(async () => {
    const raw = await invokeCli({ fullPrompt, model: effectiveModel, effort });
    const parsed = extractJsonObject(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
      const preview = String(raw || '(空输出)').replace(/\s+/g, ' ').slice(0, 180);
      const err = new Error(`AI 提炼生词解析失败：${preview}`);
      err.code = 'PARSE_ERROR';
      throw err;
    }
    return {
      summary: String(parsed.summary || '').trim(),
      items: parsed.items
        .filter((it) => it && it.word)
        .slice(0, count)
        .map((it) => ({
          word: String(it.word).trim(),
          phonetic: String(it.phonetic || '').trim(),
          pos: String(it.pos || '').trim(),
          meaning: String(it.meaning || '').trim(),
          memoryTip: String(it.memoryTip || '').trim(),
          contextSentence: String(it.contextSentence || '').trim().slice(0, 260),
        })),
    };
  });

  const elapsed = Date.now() - start;
  stats.lastDurationMs = elapsed;
  stats.totalTranslated += data.items.length;
  cache.set(cacheKey, JSON.stringify(data));
  console.log(`[extract-vocab] 模型=${effectiveModel} 提炼=${data.items.length}词 耗时=${elapsed}ms`);

  return {
    ok: true,
    ...data,
    cached: false,
    modelUsed: effectiveModel,
    durationMs: elapsed,
  };
}

// ---------------------------------------------------------------------------
// Models Discovery (cached for 5 minutes)
// ---------------------------------------------------------------------------

let modelsCache = {
  checkedAt: 0,
  authenticated: null,
  models: [],
  rawMessage: '',
};

function checkModelsAndAuth(force = false) {
  const now = Date.now();
  if (!force && now - modelsCache.checkedAt < 5 * 60 * 1000 && modelsCache.checkedAt > 0) {
    return Promise.resolve(modelsCache);
  }

  return new Promise((resolve) => {
    if (!CLI || CLI.name !== 'agy') {
      modelsCache = {
        checkedAt: now,
        authenticated: CLI ? true : false,
        models: [],
        rawMessage: CLI ? `Using ${CLI.name}` : 'CLI not found',
      };
      return resolve(modelsCache);
    }

    const isWinCmdShim = IS_WIN && /\.(cmd|bat)$/i.test(CLI.bin);
    const child = spawn(CLI.bin, ['models'], {
      cwd: WORKDIR,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildChildEnv(),
      windowsHide: true,
      shell: isWinCmdShim,
    });

    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, 8000);

    child.stdout.on('data', (c) => (out += c.toString('utf8')));
    child.stderr.on('data', (c) => (err += c.toString('utf8')));

    child.on('close', (code) => {
      clearTimeout(timer);
      const combined = `${out}\n${err}`.trim();
      if (detectAuthError(combined)) {
        modelsCache = {
          checkedAt: now,
          authenticated: false,
          models: [],
          rawMessage: '尚未登录 agy CLI，请在终端执行 `agy` 完成登录。',
        };
        return resolve(modelsCache);
      }

      const models = [];
      if (code === 0) {
        const lines = out.split(/\r?\n/);
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          if (/^(available|model|name|---|===)/i.test(line)) continue;
          const cleaned = line.replace(/^[*•\-\s]+/, '').trim();
          const token = cleaned.split(/\s{2,}|\t/)[0]?.trim();
          if (token && token.length >= 2 && token.length <= 80 && !token.includes(':')) {
            if (!models.includes(token)) models.push(token);
          }
        }
      }

      modelsCache = {
        checkedAt: now,
        authenticated: code === 0,
        models,
        rawMessage: code === 0 ? 'ok' : combined.slice(0, 200),
      };
      resolve(modelsCache);
    });

    child.on('error', () => {
      clearTimeout(timer);
      modelsCache = {
        checkedAt: now,
        authenticated: false,
        models: [],
        rawMessage: '无法执行 agy 命令',
      };
      resolve(modelsCache);
    });
  });
}

// ---------------------------------------------------------------------------
// HTTP Helpers
// ---------------------------------------------------------------------------

function setCorsHeaders(req, res) {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Requested-With');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Vary', 'Origin');
}

function sendJson(res, statusCode, body) {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(json),
  });
  res.end(json);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const err = new Error('Invalid JSON body');
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// HTTP Server
// ---------------------------------------------------------------------------

async function handleRequest(req, res) {
  setCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
  const pathname = urlObj.pathname;

  try {
    if (req.method === 'GET' && pathname === '/health') {
      const forceCheck = urlObj.searchParams.get('refresh') === '1';
      const authInfo = await checkModelsAndAuth(forceCheck);
      return sendJson(res, 200, {
        ok: Boolean(CLI),
        serverVersion: SERVER_VERSION,
        engine: CLI ? CLI.name : null,
        binaryPath: CLI ? CLI.bin : null,
        authenticated: authInfo.authenticated,
        authMessage: authInfo.rawMessage,
        models: authInfo.models,
        recommendedFastModel: pickFastModel(authInfo.models),
        cacheSize: cache.size,
        activeJobs,
        queuedJobs: jobQueue.length,
        maxConcurrency: MAX_CONCURRENCY,
        stats,
        asr: getAsrStatus(),
      });
    }

    if (req.method === 'POST' && pathname === '/translate') {
      const body = await readJsonBody(req);
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length === 0) {
        return sendJson(res, 400, { error: 'Missing items array' });
      }
      if (items.length > 30) {
        return sendJson(res, 400, { error: 'Too many items in one batch (max 30)' });
      }

      const data = await translateBatch(items, {
        targetLang: body.targetLang || '简体中文',
        style: body.style || 'natural',
        model: body.model || 'default',
        effort: body.effort || 'low',
        contextTitle: body.contextTitle || '',
        glossary: body.glossary || '',
      });
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/translate/single') {
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) {
        return sendJson(res, 400, { error: 'Missing text' });
      }
      const data = await translateBatch([{ id: '0', text }], {
        targetLang: body.targetLang || '简体中文',
        sourceLang: body.sourceLang || 'auto',
        style: body.style || 'natural',
        model: body.model || 'default',
        effort: body.effort || 'low',
        contextTitle: body.contextTitle || '',
        prevContext: body.prevContext || '',
        glossary: body.glossary || '',
      });
      return sendJson(res, 200, {
        text: data.results[0]?.text || '',
        cached: Boolean(data.results[0]?.cached),
        modelUsed: data.modelUsed,
        durationMs: data.durationMs,
      });
    }

    if (req.method === 'POST' && pathname === '/study') {
      const body = await readJsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) {
        return sendJson(res, 400, { error: 'Missing text' });
      }
      const data = await studySelection({
        text,
        contextSentence: body.contextSentence || '',
        contextTitle: body.contextTitle || '',
        model: body.model || 'auto-fast',
        effort: body.effort || 'low',
      });
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/extract-vocab') {
      const body = await readJsonBody(req);
      const articleText = String(body.articleText || '').trim();
      if (articleText.length < 40) {
        return sendJson(res, 400, { error: '当前页面英文正文过短，无法提炼生词。' });
      }
      const data = await extractArticleVocab({
        articleText,
        contextTitle: body.contextTitle || '',
        count: body.count || 10,
        model: body.model || 'auto-fast',
        effort: body.effort || 'low',
      });
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/asr-only') {
      const body = await readJsonBody(req);
      const data = await asrOnlyAudio({
        audioBase64: body.audioBase64,
        sourceLang: body.sourceLang || 'ja',
      });
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/asr-translate') {
      const body = await readJsonBody(req);
      const data = await asrAndTranslateAudio({
        audioBase64: body.audioBase64,
        sourceLang: body.sourceLang || 'ja',
        model: body.model || 'auto-fast',
        effort: body.effort || 'low',
        contextTitle: body.contextTitle || '',
        prevContext: body.prevContext || '',
        glossary: body.glossary || '',
      });
      return sendJson(res, 200, data);
    }

    if (req.method === 'POST' && pathname === '/cache/clear') {
      cache.clear();
      return sendJson(res, 200, { ok: true, cacheSize: cache.size });
    }

    if (req.method === 'POST' && pathname === '/shutdown') {
      sendJson(res, 200, { ok: true, shuttingDown: true });
      setTimeout(() => shutdown(), 100).unref();
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    const status =
      err.statusCode ||
      (err.code === 'AUTH_REQUIRED'
        ? 401
        : err.code === 'CLI_NOT_FOUND'
          ? 503
          : err.code === 'TIMEOUT'
            ? 504
            : 500);
    console.error(`[error] ${req.method} ${pathname}:`, err.code || '', err.message);
    sendJson(res, status, {
      error: err.message || 'Internal server error',
      code: err.code || 'INTERNAL_ERROR',
    });
  }
}

const server = http.createServer(handleRequest);

// Graceful shutdown
function shutdown() {
  stopWhisperServer();
  cache.saveSync();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
}

if (require.main === module) {
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  server.listen(PORT, HOST, async () => {
    const detectedProxy =
      process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.ALL_PROXY ||
      process.env.all_proxy ||
      getProxyEnv().HTTPS_PROXY ||
      '未检测到（直连或 TUN 模式）';
    console.log('');
    console.log('======================================================');
    console.log('  Immersive AI Translate · 本地桥接服务已启动');
    console.log('======================================================');
    console.log(`  服务地址 : http://${HOST}:${PORT}`);
    console.log(`  AI 引擎  : ${CLI ? `${CLI.name} (${CLI.bin})` : '未检测到 agy / gemini CLI!'}`);
    console.log(`  网络代理 : ${detectedProxy}`);
    console.log(`  并发上限 : ${MAX_CONCURRENCY}`);
    console.log(`  本地缓存 : ${cache.size} 条 (${CACHE_FILE})`);
    console.log('------------------------------------------------------');

    const status = await checkModelsAndAuth(true);
    if (status.authenticated === false) {
      console.log('  [提示] 检测到 agy 尚未登录授权！');
      console.log('  请新开终端运行一次 `agy` 完成登录，之后即可免 Key 翻译。');
    } else if (status.authenticated === true) {
      console.log('  [就绪] 已通过本地 agy 授权，可在 Chrome 中直接使用！');
      if (status.models.length > 0) {
        console.log(`  [模型] 检测到可用模型: ${status.models.slice(0, 6).join(', ')}`);
      }
    }
    console.log('======================================================');
    console.log('');
  });
} else {
  module.exports = {
    handleRequest,
    extractJsonObject,
    normalizeParsedTranslations,
    parseScutilProxy,
    parseWindowsRegistryProxy,
    parseGlossaryLines,
    pickFastModel,
    isWordOrShortPhrase,
    studySelection,
    extractArticleVocab,
    getAsrStatus,
    cleanAsrTranscript,
    asrOnlyAudio,
    asrAndTranslateAudio,
    translateBatch,
    cache,
  };
}
