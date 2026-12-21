import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const SECRETS_DIR = process.env.CUA_SECRETS_DIR || path.join(os.homedir(), ".config/cua/secrets");
const DEFAULT_VOICE_ID = "CwhRBWXzGAHq8TQ4Fs17";
const REALTIME_STT_URL = "wss://api.elevenlabs.io/v1/speech-to-text/realtime";
const PCM_CHUNK_BYTES = 3200;

export function readSecret(envKey, filename) {
  if (process.env[envKey]) return process.env[envKey].trim();
  const full = path.join(SECRETS_DIR, filename);
  if (existsSync(full)) return readFileSync(full, "utf8").trim();
  return null;
}

export async function synthesizeElevenLabs(text, {
  outPath,
  voiceId = DEFAULT_VOICE_ID,
  modelId = "eleven_flash_v2_5",
  outputFormat = null,
  apiKey = readSecret("ELEVENLABS_API_KEY", "elevenlabs-api-key"),
} = {}) {
  if (!apiKey) throw new Error("Missing ElevenLabs API key (ELEVENLABS_API_KEY or $CUA_SECRETS_DIR/elevenlabs-api-key)");
  const fmt = outputFormat ?? (outPath?.endsWith(".pcm") ? "pcm_16000" : null);
  const qs = fmt ? `?output_format=${encodeURIComponent(fmt)}` : "";
  const t0 = performance.now();
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}${qs}`, {
    method: "POST",
    headers: {
      "xi-api-key": apiKey,
      "content-type": "application/json",
      ...(fmt ? {} : { accept: "audio/mpeg" }),
    },
    body: JSON.stringify({
      text: String(text),
      model_id: modelId,
      voice_settings: { stability: 0.45, similarity_boost: 0.75 },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`ElevenLabs TTS HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const bytes = Buffer.from(await res.arrayBuffer());
  if (outPath) {
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, bytes);
  }
  return { path: outPath ?? null, bytes: bytes.length, ms: Math.round(performance.now() - t0), voiceId, modelId, outputFormat: fmt ?? "mp3" };
}

function contentTypeForAudio(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".wav") return "audio/wav";
  if (ext === ".m4a" || ext === ".mp4") return "audio/mp4";
  if (ext === ".ogg") return "audio/ogg";
  return "audio/mpeg";
}

export async function transcribeElevenLabsRealtimePcm(pcmInput, {
  modelId = "scribe_v2_realtime",
  languageCode = "en",
  commitStrategy = "manual",
  vadSilenceSecs = 0.45,
  chunkDelayMs = 20,
  onPartial = null,
  apiKey = readSecret("ELEVENLABS_API_KEY", "elevenlabs-api-key"),
  WebSocketImpl = globalThis.WebSocket,
} = {}) {
  if (!apiKey) throw new Error("Missing ElevenLabs API key (ELEVENLABS_API_KEY or $CUA_SECRETS_DIR/elevenlabs-api-key)");
  const pcm = Buffer.isBuffer(pcmInput) ? pcmInput : readFileSync(pcmInput);
  const vadQs = commitStrategy === "vad" ? `&vad_silence_threshold_secs=${encodeURIComponent(String(vadSilenceSecs))}` : "";
  const wsUrl = `${REALTIME_STT_URL}?model_id=${encodeURIComponent(modelId)}&audio_format=pcm_16000&commit_strategy=${encodeURIComponent(commitStrategy)}${vadQs}&language_code=${encodeURIComponent(languageCode)}`;
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const ws = new WebSocketImpl(wsUrl, { headers: { "xi-api-key": apiKey } });
    let connMs = 0;
    let commitSentAt = 0;
    let partialCount = 0;
    let done = false;
    const finish = (err, val) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`ElevenLabs realtime STT timed out (${modelId})`)), 15_000);
    ws.addEventListener("message", async ev => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.message_type === "session_started") {
        connMs = Math.round(performance.now() - t0);
        for (let off = 0; off < pcm.length; off += PCM_CHUNK_BYTES) {
          if (done) return;
          const slice = pcm.subarray(off, Math.min(off + PCM_CHUNK_BYTES, pcm.length));
          const isLast = off + PCM_CHUNK_BYTES >= pcm.length;
          ws.send(JSON.stringify({
            message_type: "input_audio_chunk",
            audio_base_64: slice.toString("base64"),
            commit: isLast,
            sample_rate: 16000,
          }));
          if (isLast) commitSentAt = performance.now();
          else if (chunkDelayMs > 0) await new Promise(r => setTimeout(r, chunkDelayMs));
        }
      } else if (msg.message_type === "partial_transcript") {
        partialCount++;
        const txt = String(msg.text ?? "").trim();
        if (txt && onPartial) { try { onPartial(txt); } catch {} }
      } else if (msg.message_type === "committed_transcript") {
        const commitMs = commitSentAt ? Math.round(performance.now() - commitSentAt) : Math.round(performance.now() - t0);
        finish(null, {
          text: String(msg.text ?? "").trim(),
          confidence: null,
          ms: commitMs,
          commitMs,
          connMs,
          totalStreamMs: Math.round(performance.now() - t0),
          partialCount,
          provider: `elevenlabs:${modelId}`,
        });
      } else if (msg.message_type?.includes("error") || msg.error) {
        finish(new Error(`ElevenLabs realtime STT error: ${JSON.stringify(msg).slice(0, 200)}`));
      }
    });
    ws.addEventListener("error", e => finish(new Error(`ElevenLabs realtime WS error: ${e?.message ?? "failed"}`)));
  });
}

export async function transcribeElevenLabsRest(audioPath, {
  modelId = "scribe_v2",
  apiKey = readSecret("ELEVENLABS_API_KEY", "elevenlabs-api-key"),
} = {}) {
  if (!apiKey) throw new Error("Missing ElevenLabs API key (ELEVENLABS_API_KEY or $CUA_SECRETS_DIR/elevenlabs-api-key)");
  const bytes = readFileSync(audioPath);
  const form = new FormData();
  form.append("model_id", modelId);
  form.append("language_code", "eng");
  form.append("file", new Blob([bytes], { type: contentTypeForAudio(audioPath) }), path.basename(audioPath));
  const t0 = performance.now();
  const res = await fetch("https://api.elevenlabs.io/v1/speech-to-text", {
    method: "POST",
    headers: { "xi-api-key": apiKey },
    body: form,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`ElevenLabs STT HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  return {
    text: String(data?.text ?? "").trim(),
    confidence: typeof data?.language_probability === "number" ? data.language_probability : null,
    ms: Math.round(performance.now() - t0),
    provider: `elevenlabs:${modelId}`,
  };
}

export async function transcribeDeepgram(audioPath, {
  model = "nova-3",
  apiKey = readSecret("DEEPGRAM_API_KEY", "deepgram-api-key"),
} = {}) {
  if (!apiKey) throw new Error("Missing Deepgram API key (DEEPGRAM_API_KEY or $CUA_SECRETS_DIR/deepgram-api-key)");
  const bytes = readFileSync(audioPath);
  const t0 = performance.now();
  const res = await fetch(`https://api.deepgram.com/v1/listen?model=${encodeURIComponent(model)}&smart_format=true&punctuate=true`, {
    method: "POST",
    headers: {
      authorization: `Token ${apiKey}`,
      "content-type": contentTypeForAudio(audioPath),
    },
    body: bytes,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Deepgram STT HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const alt = data?.results?.channels?.[0]?.alternatives?.[0] ?? {};
  return {
    text: String(alt.transcript ?? "").trim(),
    confidence: typeof alt.confidence === "number" ? alt.confidence : null,
    ms: Math.round(performance.now() - t0),
    provider: `deepgram:${model}`,
  };
}

export async function transcribeAudio(audioPath, { provider = "elevenlabs", onPartial = null } = {}) {
  if (!existsSync(audioPath)) throw new Error(`Audio file not found: ${audioPath}`);
  const isPcm = path.extname(audioPath).toLowerCase() === ".pcm";
  if (provider === "deepgram") return transcribeDeepgram(audioPath);
  if (provider === "elevenlabs" || provider === "auto") {
    if (isPcm) return transcribeElevenLabsRealtimePcm(audioPath, { onPartial });
    return transcribeElevenLabsRest(audioPath);
  }
  throw new Error(`Unknown STT provider "${provider}". Use elevenlabs, deepgram, or auto.`);
}

export function speakStatus(text) {
  if (process.platform !== "darwin") return Promise.resolve(false);
  return new Promise(resolve => {
    execFile("/usr/bin/say", ["-r", "210", String(text).slice(0, 220)], { timeout: 10_000 }, error => resolve(!error));
  });
}

export function createSteerController({ doubleEscWindowMs = 450, now = Date.now } = {}) {
  const ac = new AbortController();
  let aborted = false;
  let abortReason = null;
  let lastEscAt = 0;
  const steerQueue = [];
  const listeners = new Set();

  function abort(reason = "stopped by user") {
    if (aborted) return;
    aborted = true;
    abortReason = reason;
    try { ac.abort(reason); } catch {}
    for (const fn of listeners) { try { fn({ type: "abort", reason }); } catch {} }
  }

  function steer(text) {
    const clean = String(text ?? "").trim();
    if (!clean) return;
    if (/^(stop|cancel|abort|halt|esc)$/i.test(clean)) {
      abort(`voice command "${clean}"`);
      return;
    }
    steerQueue.push(clean);
    for (const fn of listeners) { try { fn({ type: "steer", text: clean }); } catch {} }
  }

  function feedKey(chunk) {
    const str = String(chunk ?? "");
    if (str === "\u0003") { abort("Ctrl-C"); return true; }
    if (str === "\u001b") {
      const ts = now();
      if (ts - lastEscAt <= doubleEscWindowMs) {
        abort("double-Escape emergency stop");
        return true;
      }
      lastEscAt = ts;
    }
    return false;
  }

  function drainSteer() {
    return steerQueue.splice(0, steerQueue.length);
  }

  return {
    get aborted() { return aborted; },
    get abortReason() { return abortReason; },
    get signal() { return ac.signal; },
    abort,
    steer,
    feedKey,
    drainSteer,
    onEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}
