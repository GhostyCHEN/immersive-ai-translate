/**
 * Immersive AI Translate — MV3 Offscreen Document for Live Video Audio Capture
 *
 * Captures the active tab's audio stream via chrome.tabCapture streamId,
 * preserves normal speaker playback, runs lightweight RMS Voice Activity Detection (VAD),
 * encodes 16kHz 16-bit mono WAV clips, and streams them to local `/asr-translate`.
 */

'use strict';

let activeSession = null;

function downsampleTo16k(float32Buf, inputSampleRate) {
  const targetRate = 16000;
  if (inputSampleRate === targetRate) return float32Buf;
  const ratio = inputSampleRate / targetRate;
  const newLength = Math.max(1, Math.floor(float32Buf.length / ratio));
  const result = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const start = Math.floor(i * ratio);
    const end = Math.min(float32Buf.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    let count = 0;
    for (let j = start; j < end; j++) {
      sum += float32Buf[j];
      count += 1;
    }
    result[i] = count > 0 ? sum / count : 0;
  }
  return result;
}

function encodeWavBase64(samples16k) {
  const sampleRate = 16000;
  const numSamples = samples16k.length;
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);

  const writeStr = (offset, str) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true);  // PCM format
  view.setUint16(22, 1, true);  // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);  // Block align
  view.setUint16(34, 16, true); // Bits per sample
  writeStr(36, 'data');
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, samples16k[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function concatFloat32(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function stopActiveCapture() {
  if (!activeSession) return;
  const s = activeSession;
  activeSession = null;
  s.stopped = true;
  try { s.processor?.disconnect(); } catch {}
  try { s.silentGain?.disconnect(); } catch {}
  try { s.source?.disconnect(); } catch {}
  try { s.stream?.getTracks().forEach((t) => t.stop()); } catch {}
  try { s.audioCtx?.close(); } catch {}
}

async function startCapture(config) {
  stopActiveCapture();

  const {
    streamId,
    tabId,
    sourceLang = 'ja',
    serverUrl = 'http://127.0.0.1:17865',
    model = 'auto-fast',
    effort = 'low',
    contextTitle = '',
    glossary = '',
  } = config;

  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      mandatory: {
        chromeMediaSource: 'tab',
        chromeMediaSourceId: streamId,
      },
    },
    video: false,
  });

  const audioCtx = new AudioContext();
  await audioCtx.audioWorklet.addModule(chrome.runtime.getURL('pcm-worklet.js'));

  const source = audioCtx.createMediaStreamSource(stream);
  // Keep original audio audible to the user!
  source.connect(audioCtx.destination);

  const processor = new AudioWorkletNode(audioCtx, 'pcm-capture-processor', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    channelCount: 1,
  });
  const silentGain = audioCtx.createGain();
  silentGain.gain.value = 0;
  source.connect(processor);
  processor.connect(silentGain);
  silentGain.connect(audioCtx.destination);

  const session = {
    tabId,
    stream,
    audioCtx,
    source,
    processor,
    silentGain,
    stopped: false,
    chunks: [],
    samplesCount: 0,
    preRollBuf: new Float32Array(0),
    hasSpeech: false,
    silenceMs: 0,
    inFlight: false,
    queuedClip: null,
    prevLines: [],
  };
  activeSession = session;

  const sampleRate = audioCtx.sampleRate || 48000;
  const PRE_ROLL_SAMPLES = Math.floor(sampleRate * 0.35);
  const SPEECH_RMS_THRESHOLD = 0.0075;
  const MIN_SPEECH_SEC = 1.5;
  const MAX_CLIP_SEC = 4.0;
  const PAUSE_FLUSH_MS = 420;

  async function processClip(samples16k) {
    if (session.stopped) return;
    if (session.inFlight) {
      // Keep only the freshest waiting clip to avoid latency buildup
      session.queuedClip = samples16k;
      return;
    }

    session.inFlight = true;
    const baseUrl = serverUrl.replace(/\/+$/, '');
    try {
      const audioBase64 = encodeWavBase64(samples16k);

      // Stage 1: Fast local Whisper ASR only (~0.2s with hot whisper-server)
      const asrResp = await fetch(`${baseUrl}/asr-only`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audioBase64, sourceLang }),
      });
      const asrData = await asrResp.json().catch(() => ({}));
      if (!asrResp.ok) {
        chrome.runtime.sendMessage({
          type: 'OFFSCREEN_CAPTURE_ERROR',
          tabId,
          code: asrData.code || `HTTP_${asrResp.status}`,
          error: asrData.error || '本地语音识别失败',
        }).catch(() => {});
        if (asrData.code === 'ASR_NOT_INSTALLED') {
          stopActiveCapture();
        }
        return;
      }

      const original = String(asrData.original || '').trim();
      if (!original || session.stopped) return;

      // Immediately push Stage 1 Japanese/source text to screen!
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_CAPTION_RESULT',
        tabId,
        original,
        translated: '',
        interim: true,
        durationMs: asrData.asrMs || 0,
      }).catch(() => {});

      // Stage 2: Translate with previous subtitle context via local agy
      const langLabel =
        sourceLang === 'ja'
          ? '日语（视频口语字幕）'
          : sourceLang === 'ko'
            ? '韩语（视频字幕）'
            : sourceLang === 'en'
              ? '英语（视频字幕）'
              : 'auto';

      const trResp = await fetch(`${baseUrl}/translate/single`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: original,
          targetLang: '简体中文',
          sourceLang: langLabel,
          style: 'subtitle',
          model,
          effort,
          contextTitle,
          prevContext: session.prevLines.slice(-2).join(' / '),
          glossary,
        }),
      });
      const trData = await trResp.json().catch(() => ({}));
      if (!trResp.ok) {
        chrome.runtime.sendMessage({
          type: 'OFFSCREEN_CAPTURE_ERROR',
          tabId,
          code: trData.code || `HTTP_${trResp.status}`,
          error: trData.error || '字幕翻译失败',
        }).catch(() => {});
        return;
      }

      const translated = String(trData.text || '').trim();
      if (translated && !session.stopped) {
        session.prevLines.push(`${original} -> ${translated}`);
        if (session.prevLines.length > 4) session.prevLines.shift();
        chrome.runtime.sendMessage({
          type: 'OFFSCREEN_CAPTION_RESULT',
          tabId,
          original,
          translated,
          interim: false,
          durationMs: (asrData.asrMs || 0) + (trData.durationMs || 0),
        }).catch(() => {});
      }
    } catch (err) {
      chrome.runtime.sendMessage({
        type: 'OFFSCREEN_CAPTURE_ERROR',
        tabId,
        code: 'NETWORK_ERROR',
        error: err?.message || '无法连接本地语音听译服务',
      }).catch(() => {});
    } finally {
      session.inFlight = false;
      if (session.queuedClip && !session.stopped) {
        const next = session.queuedClip;
        session.queuedClip = null;
        processClip(next);
      }
    }
  }

  processor.port.onmessage = (event) => {
    if (session.stopped) return;
    const copy = event.data instanceof Float32Array ? event.data : new Float32Array(event.data);

    let sumSq = 0;
    for (let i = 0; i < copy.length; i++) sumSq += copy[i] * copy[i];
    const rms = Math.sqrt(sumSq / copy.length);
    const chunkMs = (copy.length / sampleRate) * 1000;

    if (rms >= SPEECH_RMS_THRESHOLD) {
      if (!session.hasSpeech && session.preRollBuf.length > 0) {
        // Prepend 0.35s pre-roll so the beginning of words is never clipped
        session.chunks.push(session.preRollBuf);
        session.samplesCount += session.preRollBuf.length;
      }
      session.hasSpeech = true;
      session.silenceMs = 0;
    } else if (session.hasSpeech) {
      session.silenceMs += chunkMs;
    }

    if (session.hasSpeech) {
      session.chunks.push(copy);
      session.samplesCount += copy.length;
      const clipSec = session.samplesCount / sampleRate;

      const forcedSplit = clipSec >= MAX_CLIP_SEC;
      const pauseSplit = clipSec >= MIN_SPEECH_SEC && session.silenceMs >= PAUSE_FLUSH_MS;

      if (pauseSplit || forcedSplit) {
        const merged = concatFloat32(session.chunks);
        // Keep trailing 0.35s overlap when force-splitting continuous fast speech
        const overlapTail =
          forcedSplit && merged.length > PRE_ROLL_SAMPLES
            ? merged.slice(merged.length - PRE_ROLL_SAMPLES)
            : new Float32Array(0);
        session.chunks = overlapTail.length > 0 ? [overlapTail] : [];
        session.samplesCount = overlapTail.length;
        session.hasSpeech = overlapTail.length > 0;
        session.silenceMs = 0;
        const downsampled = downsampleTo16k(merged, sampleRate);
        processClip(downsampled);
      }
    } else {
      // Maintain rolling 0.35s pre-roll buffer while waiting for speech onset
      const combined = concatFloat32([session.preRollBuf, copy]);
      session.preRollBuf =
        combined.length > PRE_ROLL_SAMPLES
          ? combined.slice(combined.length - PRE_ROLL_SAMPLES)
          : combined;
    }
  };

  // Stop gracefully if tab closes or track ends
  stream.getTracks().forEach((track) => {
    track.onended = () => {
      if (activeSession === session) {
        stopActiveCapture();
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_CAPTURE_STOPPED', tabId }).catch(() => {});
      }
    };
  });
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'OFFSCREEN_START_CAPTURE') {
    startCapture(msg)
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || '音频捕获启动失败' }));
    return true;
  }
  if (msg?.type === 'OFFSCREEN_STOP_CAPTURE') {
    stopActiveCapture();
    sendResponse({ ok: true });
    return false;
  }
});
