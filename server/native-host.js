#!/usr/bin/env node
/**
 * Immersive AI Translate — Chrome Native Messaging Host
 *
 * Allows the Chrome extension popup to start/stop the local bridge server
 * with a single click via Chrome's official Native Messaging API.
 *
 * Protocol: 4-byte unsigned little-endian length prefix + UTF-8 JSON payload
 * on stdin / stdout. Never write non-protocol text to stdout!
 */

'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const { spawn } = require('node:child_process');

const IS_WIN = process.platform === 'win32';
const HOST = process.env.HOST || '127.0.0.1';
const DEFAULT_PORT = Number(process.env.PORT || 17865);
const SERVER_SCRIPT = path.join(__dirname, 'index.js');

const LOG_DIR =
  IS_WIN && process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'immersive-ai-translate')
    : path.join(os.homedir(), '.cache', 'immersive-ai-translate');
const LOG_FILE = path.join(LOG_DIR, 'bridge.log');

fs.mkdirSync(LOG_DIR, { recursive: true });

// ---------------------------------------------------------------------------
// Native Messaging Framing Helpers
// ---------------------------------------------------------------------------

function writeMessage(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(payload.length, 0);
  process.stdout.write(Buffer.concat([header, payload]));
}

function readOneMessage(stream = process.stdin) {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    let expectedLen = null;

    const cleanup = () => {
      stream.removeListener('data', onData);
      stream.removeListener('end', onEnd);
      stream.removeListener('error', onError);
    };

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (expectedLen === null && buf.length >= 4) {
        expectedLen = buf.readUInt32LE(0);
        if (expectedLen > 1024 * 1024) {
          cleanup();
          reject(new Error('Native message too large'));
          return;
        }
      }
      if (expectedLen !== null && buf.length >= 4 + expectedLen) {
        const jsonBuf = buf.subarray(4, 4 + expectedLen);
        cleanup();
        try {
          resolve(JSON.parse(jsonBuf.toString('utf8')));
        } catch (err) {
          reject(err);
        }
      }
    };

    const onEnd = () => {
      cleanup();
      resolve(null);
    };

    const onError = (err) => {
      cleanup();
      reject(err);
    };

    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}

// ---------------------------------------------------------------------------
// Local Server Probe & Spawn
// ---------------------------------------------------------------------------

function httpRequest(method, port, pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: HOST,
        port,
        path: pathname,
        method,
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c.toString('utf8')));
        res.on('end', () => {
          try {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data ? JSON.parse(data) : null });
          } catch {
            resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: null });
          }
        });
      }
    );
    req.on('error', () => resolve({ ok: false }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false });
    });
    req.end();
  });
}

function parsePort(serverUrl) {
  if (!serverUrl) return DEFAULT_PORT;
  try {
    const u = new URL(serverUrl);
    return Number(u.port) || DEFAULT_PORT;
  } catch {
    return DEFAULT_PORT;
  }
}

function buildSpawnPath() {
  const home = os.homedir();
  const extra = IS_WIN
    ? [
        path.join(home, '.local', 'bin'),
        path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Programs', 'Antigravity'),
        path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Antigravity', 'bin'),
        path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'npm'),
      ]
    : [
        path.join(home, '.local', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ];
  const sep = IS_WIN ? ';' : ':';
  return [...extra, process.env.PATH || ''].filter(Boolean).join(sep);
}

async function handleAction(msg) {
  const action = msg?.action || 'start';
  const port = parsePort(msg?.serverUrl);

  if (action === 'ping') {
    const probe = await httpRequest('GET', port, '/health', 1200);
    return { ok: true, hostVersion: '1.0.0', running: probe.ok, port };
  }

  if (action === 'stop') {
    const res = await httpRequest('POST', port, '/shutdown', 2000);
    return { ok: true, stopped: res.ok };
  }

  if (action === 'restart') {
    await httpRequest('POST', port, '/shutdown', 2000);
    // Wait up to 2.5s for old process to exit and release port
    for (let i = 0; i < 10; i++) {
      await new Promise((r) => setTimeout(r, 250));
      const alive = await httpRequest('GET', port, '/health', 500);
      if (!alive.ok) break;
    }
    return handleAction({ ...msg, action: 'start' });
  }

  if (action === 'start') {
    const existing = await httpRequest('GET', port, '/health', 1200);
    if (existing.ok) {
      return { ok: true, alreadyRunning: true, port, health: existing.body };
    }

    const logFd = fs.openSync(LOG_FILE, 'a');
    try {
      const child = spawn(process.execPath, [SERVER_SCRIPT], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: {
          ...process.env,
          PORT: String(port),
          PATH: buildSpawnPath(),
        },
      });
      child.unref();

      // Poll until the server responds (up to 6s)
      for (let i = 0; i < 24; i++) {
        await new Promise((r) => setTimeout(r, 250));
        const probe = await httpRequest('GET', port, '/health', 1000);
        if (probe.ok) {
          return {
            ok: true,
            started: true,
            pid: child.pid,
            port,
            logFile: LOG_FILE,
            health: probe.body,
          };
        }
      }

      return {
        ok: false,
        error: `本地服务启动超时，请查看日志：${LOG_FILE}`,
        logFile: LOG_FILE,
      };
    } finally {
      fs.closeSync(logFd);
    }
  }

  return { ok: false, error: `Unknown action: ${action}` };
}

async function main() {
  try {
    const msg = await readOneMessage();
    if (!msg) {
      process.exit(0);
    }
    const resp = await handleAction(msg);
    writeMessage(resp);
  } catch (err) {
    writeMessage({
      ok: false,
      error: err?.message || 'Native host execution failed',
    });
  }
}

if (require.main === module) {
  main();
} else {
  module.exports = { readOneMessage, writeMessage, handleAction, parsePort };
}
