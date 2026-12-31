#!/usr/bin/env node
/**
 * Immersive AI Translate — Zero-Dependency Automated Regression Test Suite
 *
 * Run via: npm test (or node test/run-tests.js)
 */

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { Readable } = require('node:stream');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'iat-suite-'));
const mockAgy = path.join(tmpDir, process.platform === 'win32' ? 'mock-agy.cmd' : 'mock-agy');
const mockWhisper = path.join(tmpDir, process.platform === 'win32' ? 'mock-whisper.cmd' : 'mock-whisper');
const mockModel = path.join(tmpDir, 'ggml-small.bin');
fs.writeFileSync(mockModel, 'dummy-model');
fs.writeFileSync(
  mockWhisper,
  `#!${process.execPath}
console.log('[00:00.000 --> 00:02.500] 今日は本当にいい天気ですね');
`,
  { mode: 0o755 }
);

fs.writeFileSync(
  mockAgy,
  `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === 'models') {
  console.log('Available models:\\n  gemini-helium-high\\n  gemini-helium-medium\\n  gemini-helium-low\\n  gemini-neon-high');
  process.exit(0);
}
const modelIdx = args.indexOf('--model');
const model = modelIdx >= 0 ? args[modelIdx + 1] : 'default';
if (/-(low|medium|high|xhigh)$/i.test(model) && args.includes('--effort')) {
  console.error('error: --model ' + model + ' conflicts with --effort');
  process.exit(1);
}
const prompt = args[args.indexOf('--print') + 1] || '';
if (prompt.includes('<ARTICLE>')) {
  console.log(JSON.stringify({
    summary: '测试导读总结',
    items: [
      { word: 'friction', phonetic: '/ˈfrɪk.ʃən/', pos: 'n.', meaning: '阻力', memoryTip: 'frict+ion', contextSentence: 'Friction is necessary.' }
    ]
  }));
  process.exit(0);
}
if (prompt.includes('"mode": "word"') && prompt.includes('"lang": "ja"')) {
  console.log(JSON.stringify({
    mode: 'word',
    lang: 'ja',
    word: '大丈夫',
    phonetic: 'だいじょうぶ · daijōbu',
    pos: '形容动词 · N5',
    contextMeaning: '没关系、不要紧',
    commonMeanings: ['没问题；放心'],
    memoryTip: '原指“大丈夫（可靠稳重）”，引申为靠得住、没问题',
    collocations: ['大丈夫ですか - 您没事吧'],
    examples: [{ en: '大丈夫、なんとかなるよ。', zh: '没关系，总会有办法的。' }]
  }));
  process.exit(0);
}
if (prompt.includes('"mode": "word"')) {
  console.log(JSON.stringify({
    mode: 'word',
    word: 'hinder',
    phonetic: '/ˈhɪn.dər/',
    pos: 'v.',
    contextMeaning: '阻碍',
    commonMeanings: ['v. 阻碍；妨碍'],
    memoryTip: 'hind(后)+er',
    collocations: ['hinder growth - 阻碍成长'],
    examples: [{ en: 'Do not hinder progress.', zh: '不要阻碍进步。' }]
  }));
  process.exit(0);
}
if (prompt.includes('"mode": "sentence"')) {
  console.log(JSON.stringify({
    mode: 'sentence',
    translation: '不要让工具阻碍未来的你。',
    keyVocab: [{ word: 'hinder', phonetic: '/ˈhɪn.dər/', meaning: '阻碍' }],
    grammarTip: '祈使句简洁有力。'
  }));
  process.exit(0);
}
const m = prompt.match(/<INPUT_JSON>\\s*([\\s\\S]*?)\\s*<\\/INPUT_JSON>/);
const obj = JSON.parse(m[1]);
const isEn = prompt.includes('English');
const hasG = prompt.includes('Agent => 智能体');
const isJaSub = prompt.includes('影视与视频字幕组') && prompt.includes('前一句字幕上文');
const out = {};
for (const [k, v] of Object.entries(obj)) {
  out[k] = (isJaSub ? '[JA-SUB:' : isEn ? '[EN:' : '[ZH:') + model + (hasG ? '+G' : '') + ']' + v;
}
console.log(JSON.stringify(out));
`,
  { mode: 0o755 }
);

process.env.AGY_BIN = mockAgy;
process.env.WHISPER_BIN = mockWhisper;
process.env.WHISPER_MODEL = mockModel;
process.env.HOME = tmpDir;

const srv = require(path.join(ROOT, 'server', 'index.js'));

function callHandler(method, url, body) {
  return new Promise((resolve) => {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body), 'utf8')] : []);
    req.method = method;
    req.url = url;
    req.headers = { origin: 'chrome-extension://bglaflmilcoidedapkgggjefnfklanjn' };
    const headers = {};
    const res = {
      status: 200,
      setHeader(k, v) { headers[k.toLowerCase()] = v; },
      writeHead(code) { this.status = code; },
      end(data) {
        const text = data ? data.toString('utf8') : '';
        resolve({ status: this.status, headers, json: text ? JSON.parse(text) : null });
      },
    };
    srv.handleRequest(req, res);
  });
}

async function testNativeHostPing() {
  if (process.platform === 'win32') return;
  await new Promise((resolve, reject) => {
    const child = spawn(path.join(ROOT, 'server', 'native-host.sh'), [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = Buffer.alloc(0);
    child.stdout.on('data', (c) => (out = Buffer.concat([out, c])));
    child.on('close', (code) => {
      try {
        assert.equal(code, 0);
        assert.ok(out.length >= 4);
        const len = out.readUInt32LE(0);
        const body = JSON.parse(out.subarray(4, 4 + len).toString('utf8'));
        assert.equal(body.ok, true);
        assert.equal(body.hostVersion, '1.0.0');
        resolve();
      } catch (err) {
        reject(err);
      }
    });
    const payload = Buffer.from(JSON.stringify({ action: 'ping', serverUrl: 'http://127.0.0.1:17865' }));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    child.stdin.end(Buffer.concat([header, payload]));
  });
}

(async () => {
  const results = [];
  const run = async (name, fn) => {
    await fn();
    results.push(`PASS ${name}`);
  };

  try {
    await run('manifest & asset integrity', async () => {
      const extDir = path.join(ROOT, 'extension');
      const m = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
      assert.equal(m.manifest_version, 3);
      assert.ok(m.permissions.includes('nativeMessaging'));
      assert.ok(m.permissions.includes('tabCapture'));
      assert.ok(m.permissions.includes('offscreen'));
      assert.ok(fs.existsSync(path.join(extDir, 'offscreen.html')));
      assert.ok(fs.existsSync(path.join(extDir, 'offscreen.js')));
      assert.ok(fs.existsSync(path.join(extDir, 'pcm-worklet.js')));
      assert.ok(m.commands['toggle-translate']);
      assert.ok(m.commands['toggle-display-mode']);
      for (const f of [
        m.action.default_popup,
        m.background.service_worker,
        ...Object.values(m.icons),
        ...m.content_scripts.flatMap((c) => [...c.js, ...c.css]),
      ]) {
        assert.ok(fs.existsSync(path.join(extDir, f)), `Missing ${f}`);
      }
    });

    await run('proxy parsers (macOS scutil & Windows Registry)', async () => {
      const mac = srv.parseScutilProxy('HTTPSEnable : 1\nHTTPSProxy : 127.0.0.1\nHTTPSPort : 7897\n');
      assert.equal(mac.HTTPS_PROXY, 'http://127.0.0.1:7897');
      const win = srv.parseWindowsRegistryProxy('ProxyEnable REG_DWORD 0x1\nProxyServer REG_SZ 127.0.0.1:7890');
      assert.equal(win.HTTPS_PROXY, 'http://127.0.0.1:7890');
      const winOff = srv.parseWindowsRegistryProxy('ProxyEnable REG_DWORD 0x0\nProxyServer REG_SZ 127.0.0.1:7890');
      assert.deepEqual(winOff, {});
    });

    await run('fast model priority & glossary parser', async () => {
      assert.equal(
        srv.pickFastModel(['gemini-helium-high', 'gemini-helium-medium', 'gemini-helium-low']),
        'gemini-helium-low'
      );
      assert.deepEqual(srv.parseGlossaryLines('Agent=智能体\nPrompt->提示词'), [
        'Agent => 智能体',
        'Prompt => 提示词',
      ]);
    });

    await run('GET /health & recommendedFastModel', async () => {
      const h = await callHandler('GET', '/health?refresh=1');
      assert.equal(h.status, 200);
      assert.equal(h.json.recommendedFastModel, 'gemini-helium-low');
    });

    await run('POST /translate (auto-fast, glossary, links, cache hit)', async () => {
      const t1 = await callHandler('POST', '/translate', {
        items: [{ id: '1', text: 'Read [[L0]]docs[[/L0]] for Agent' }],
        model: 'auto-fast',
        effort: 'low',
        glossary: 'Agent=智能体',
      });
      assert.equal(t1.status, 200);
      assert.equal(t1.json.modelUsed, 'gemini-helium-low');
      assert.equal(t1.json.results[0].cached, false);
      assert.ok(t1.json.results[0].text.includes('[ZH:gemini-helium-low+G]'));

      const t2 = await callHandler('POST', '/translate', {
        items: [{ id: '1', text: 'Read [[L0]]docs[[/L0]] for Agent' }],
        model: 'auto-fast',
        effort: 'low',
        glossary: 'Agent=智能体',
      });
      assert.equal(t2.json.results[0].cached, true);
    });

    await run('POST /translate/single (zh -> en & suffixed model conflict guard)', async () => {
      const en = await callHandler('POST', '/translate/single', {
        text: '你好世界',
        targetLang: 'English',
        model: 'gemini-helium-high',
        effort: 'low',
      });
      assert.equal(en.status, 200);
      assert.ok(en.json.text.startsWith('[EN:gemini-helium-high]'));
    });

    await run('POST /translate/single (Japanese video subtitle with prevContext)', async () => {
      const ja = await callHandler('POST', '/translate/single', {
        text: '大丈夫、なんとかなるよ',
        sourceLang: '日语（视频口语字幕）',
        style: 'subtitle',
        prevContext: '本当に間に合うかな？ -> 真的来得及吗？',
        model: 'auto-fast',
      });
      assert.equal(ja.status, 200);
      assert.ok(ja.json.text.startsWith('[JA-SUB:gemini-helium-low]'));
    });

    await run('POST /study (word mode, sentence mode, cache hit)', async () => {
      const w = await callHandler('POST', '/study', {
        text: 'hinder',
        contextSentence: 'Do not hinder progress.',
        model: 'auto-fast',
      });
      assert.equal(w.status, 200);
      assert.equal(w.json.card.mode, 'word');
      assert.equal(w.json.card.phonetic, '/ˈhɪn.dər/');

      const s = await callHandler('POST', '/study', {
        text: 'Do not let tools hinder the future you in daily work.',
        model: 'auto-fast',
      });
      assert.equal(s.status, 200);
      assert.equal(s.json.card.mode, 'sentence');
      assert.equal(s.json.card.keyVocab.length, 1);

      const jaWord = await callHandler('POST', '/study', {
        text: '大丈夫だよ',
        contextSentence: '大丈夫だよ、心配しないで。',
        model: 'auto-fast',
      });
      assert.equal(jaWord.status, 200);
      assert.equal(jaWord.json.card.lang, 'ja');
      assert.equal(jaWord.json.card.word, '大丈夫');
    });

    await run('POST /extract-vocab (AI article vocab + TL;DR)', async () => {
      const ex = await callHandler('POST', '/extract-vocab', {
        articleText: 'Friction is necessary for growth. Modern tools can help or hinder our creativity.',
        contextTitle: 'Friction',
      });
      assert.equal(ex.status, 200);
      assert.equal(ex.json.summary, '测试导读总结');
      assert.equal(ex.json.items.length, 1);
    });

    await run('POST /asr-only & /asr-translate (2-stage Japanese live ASR)', async () => {
      assert.equal(srv.cleanAsrTranscript('ご視聴ありがとうございました'), '');
      assert.equal(srv.cleanAsrTranscript('[00:00.000 --> 00:02.000] すごいですね'), 'すごいですね');
      const dummyWav = Buffer.alloc(3200, 1).toString('base64');

      const only = await callHandler('POST', '/asr-only', {
        audioBase64: dummyWav,
        sourceLang: 'ja',
      });
      assert.equal(only.status, 200);
      assert.equal(only.json.original, '今日は本当にいい天気ですね');

      const asr = await callHandler('POST', '/asr-translate', {
        audioBase64: dummyWav,
        sourceLang: 'ja',
        prevContext: 'おはよう -> 早安',
      });
      assert.equal(asr.status, 200);
      assert.equal(asr.json.original, '今日は本当にいい天気ですね');
      assert.ok(asr.json.translated.includes('今日は本当にいい天気ですね'));
    });

    await run('POST /cache/clear', async () => {
      const clr = await callHandler('POST', '/cache/clear');
      assert.equal(clr.status, 200);
      assert.equal(clr.json.cacheSize, 0);
    });

    await run('Native Messaging binary framing (server/native-host.sh)', testNativeHostPing);

    console.log('\n' + results.join('\n'));
    console.log(`\nALL ${results.length} TESTS PASSED!`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
})().then(
  () => process.exit(0),
  (err) => {
    console.error('\nTEST SUITE FAILED:', err);
    process.exit(1);
  }
);
