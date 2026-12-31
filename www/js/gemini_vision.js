/**
 * Çok Sağlayıcılı Görsel Okuma Motoru:
 * 1) OpenRouter (`sk-or-v1-...`)     -> Ücretsiz Vision modelleri (50/gün × 6'lı kolaj = 300 kağıt/gün, kredi kartsız!)
 * 2) NVIDIA NIM (`nvapi-...`)        -> Ücretsiz prototipleme (~40 istek/dk, 4'lü kolajla yüzlerce kağıt/gün, kredi kartsız!)
 * 3) Google AI Studio (`AIza...`)    -> Gemma 4 / Gemma 3 27B (~14.400/gün), Gemini 2.5 Flash-Lite, Gemini 2.5 Flash
 * 4) Vertex AI Express (`AQ....`)    -> Gemini 2.5 Flash / Lite
 *
 * Tek kağıt + Toplu Kolaj Okuma (1 istek = 4–6 kağıt) ve otomatik 429/500/503/boş-yanıt model geçişi destekler.
 */

import { extractBase64Payload } from './image_processor.js';
import { isAndroidNativeApp, nativeAndroidHttpPost } from './local_ocr.js';

export const GEMINI_MODELS = [
  { id: 'gemma-3-27b-it', label: 'Gemma 3 27B Vision (AI Studio — Çok Yüksek Ücretsiz Kota)' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite (Hızlı — 6\'lı Kolajla 120/gün)' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Çok Doğru — 6\'lı Kolajla 120/gün)' },
  { id: 'gemma-3-12b-it', label: 'Gemma 3 12B Vision (AI Studio — Yüksek Kota)' },
  { id: 'gemini-flash-latest', label: 'Gemini Flash (En Güncel — AI Studio)' },
];

export const OPENROUTER_FALLBACK_MODELS = [
  { id: 'google/gemma-4-31b-it:free', label: 'OpenRouter — Gemma 4 31B Vision (Önerilen • Türkçe El Yazısı)' },
  { id: 'nvidia/nemotron-3.5-super-vl:free', label: 'OpenRouter — Nemotron 3.5 Super VL (Ücretsiz • 1M Bağlam)' },
  { id: 'google/gemma-4-26b-a4b-it:free', label: 'OpenRouter — Gemma 4 26B Vision (Ücretsiz • Hızlı)' },
  { id: 'openrouter/free', label: 'OpenRouter — Otomatik Yedek Ücretsiz Vision' },
];

export const NVIDIA_FALLBACK_MODELS = [
  { id: 'nvidia/nemotron-3.5-super-vl-120b-a12b', label: 'NVIDIA NIM — Nemotron 3.5 Super VL (Ücretsiz • 40/dk)' },
  { id: 'google/gemma-4-31b-it', label: 'NVIDIA NIM — Gemma 4 31B Vision (Ücretsiz • 40/dk)' },
  { id: 'meta/llama-3.2-90b-vision-instruct', label: 'NVIDIA NIM — Llama 3.2 90B Vision (Ücretsiz • 40/dk)' },
  { id: 'meta/llama-3.2-11b-vision-instruct', label: 'NVIDIA NIM — Llama 3.2 11B Vision (Ücretsiz • Hızlı)' },
];

const VERTEX_CANDIDATE_MODELS = [
  { id: 'gemini-2.5-flash-lite', label: 'Vertex AI — Gemini 2.5 Flash-Lite (En Hızlı)' },
  { id: 'gemini-2.5-flash', label: 'Vertex AI — Gemini 2.5 Flash (Dengeli & Çok Doğru)' },
  { id: 'gemini-2.5-pro', label: 'Vertex AI — Gemini 2.5 Pro (Yavaş — Zor El Yazısı)' },
  { id: 'gemini-2.0-flash', label: 'Vertex AI — Gemini 2.0 Flash' },
];

const AI_STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google/models';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const NVIDIA_URL = 'https://integrate.api.nvidia.com/v1/chat/completions';
const NVIDIA_MODELS_URL = 'https://integrate.api.nvidia.com/v1/models';

const GITHUB_RETIRED_MSG =
  'GitHub Models (models.github.ai) Temmuz 2026 itibarıyla kapatıldığı için yalnızca "OK" yanıtı dönmektedir. Kredi kartsız ve ücretsiz yüksek kota için Ayarlar\'dan OpenRouter (sk-or-v1-...) veya NVIDIA Build (nvapi-...) anahtarı alın.';

export function detectProviderFromKey(apiKey) {
  const k = String(apiKey || '').trim();
  if (/^nvapi-/i.test(k)) return 'nvidia_nim';
  if (/^sk-or-/i.test(k)) return 'openrouter';
  if (/^(github_pat_|ghp_|gho_|ghu_)/i.test(k)) return 'github_retired';
  if (k.startsWith('AQ.')) return 'vertex_express';
  return 'ai_studio';
}

export function normalizeModelId(model) {
  return String(model || '').trim().replace(/^models\//i, '') || 'gemma-3-27b-it';
}

export function isGemmaModel(modelId) {
  return /^(?:google\/)?gemma-/i.test(normalizeModelId(modelId));
}

function supportsZeroThinkingBudget(modelId) {
  const s = normalizeModelId(modelId).toLowerCase();
  if (isGemmaModel(s) || s.includes('pro') || s.includes('2.0')) return false;
  return s.includes('2.5-flash') || s.includes('flash-latest') || /gemini-[3-9].*flash/.test(s);
}

function scoreModelForExamOcr(id) {
  const s = id.toLowerCase();
  if (s === 'gemma-4-31b-it') return 1130;
  if (s === 'gemma-4-26b-a4b-it') return 1115;
  if (s === 'gemma-3-27b-it') return 1100;
  if (s === 'gemma-3-12b-it') return 1070;
  if (s === 'gemini-2.5-flash-lite') return 1040;
  if (s === 'gemini-2.5-flash') return 1020;
  if (s === 'gemini-flash-latest') return 980;
  const vm = s.match(/gemini-(\d+(?:\.\d+)?)/);
  const ver = vm ? parseFloat(vm[1]) : 1.0;
  let score = ver * 100;
  if (s.includes('flash') && !s.includes('lite')) score += 60;
  else if (s.includes('flash-lite')) score += 55;
  else if (s.includes('pro')) score += 30;
  if (!s.includes('preview') && !s.includes('exp') && !s.includes('thinking')) score += 20;
  return score;
}

function isSuitableVisionModel(modelObj) {
  const methods = Array.isArray(modelObj?.supportedGenerationMethods)
    ? modelObj.supportedGenerationMethods
    : [];
  if (!methods.includes('generateContent')) return false;
  const id = normalizeModelId(modelObj?.name || '').toLowerCase();

  const isGemmaVision = /^gemma-3-(27b|12b|4b)-it$/.test(id) || /^gemma-[4-9].*-it$/.test(id);
  const isGemini = id.startsWith('gemini-');
  if (!isGemini && !isGemmaVision) return false;

  const blocked = [
    'embedding', 'imagen', 'veo', 'tts', 'audio', 'speech',
    'aqa', 'bis', 'robotics', 'computer-use', 'deep-research', 'live',
  ];
  return !blocked.some((b) => id.includes(b));
}

function scoreOpenRouterVisionModel(id) {
  const s = String(id || '').toLowerCase();
  if (s === 'openrouter/free') return 900;
  if (s.includes('gemma-4-31b')) return 1500;
  if (s.includes('nemotron') && s.includes('vl')) return 1460;
  if (s.includes('gemma-4-26b')) return 1420;
  if (s.includes('gemma-4')) return 1380;
  if (s.includes('qwen') && (s.includes('vl') || s.includes('3.8') || s.includes('3.5'))) return 1340;
  if (s.includes('gemma-3-27b')) return 1300;
  if (s.includes('llama-4')) return 1240;
  if (s.includes('mistral') || s.includes('pixtral')) return 1180;
  return 1000;
}

function isSuitableNvidiaVisionModel(id) {
  const s = String(id || '').toLowerCase();
  const blocked = [
    'embed', 'rerank', 'guard', 'reward', 'safety', 'audio', 'speech',
    'whisper', 'tts', 'cosmos', 'translate', 'flux', 'sdxl', 'diffusion',
    'parse', 'deplot', 'kosmos', 'neva', 'paligemma', 'fuyu', 'ocr-1', '1b', '2b',
  ];
  if (blocked.some((b) => s.includes(b))) return false;
  return (
    s.includes('vl') ||
    s.includes('vision') ||
    s.includes('multimodal') ||
    s.includes('pixtral') ||
    /gemma-[34]/.test(s) ||
    /llama-4-(maverick|scout)/.test(s)
  );
}

function scoreNvidiaVisionModel(id) {
  const s = String(id || '').toLowerCase();
  if (s.includes('nemotron-3.5-super-vl')) return 1500;
  if (s.includes('nemotron') && s.includes('vl')) return 1440;
  if (s.includes('gemma-4-31b')) return 1400;
  if (s.includes('gemma-4')) return 1360;
  if (s.includes('llama-4-maverick')) return 1340;
  if (s.includes('llama-4-scout')) return 1320;
  if (s.includes('qwen') && s.includes('vl')) return 1290;
  if (s.includes('llama-3.2-90b-vision')) return 1260;
  if (s.includes('gemma-3-27b')) return 1240;
  if (s.includes('pixtral')) return 1200;
  if (s.includes('llama-3.2-11b-vision')) return 1150;
  return 1000;
}

export function extractJsonFromText(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const firstBracket = cleaned.indexOf('[');
    let start = -1;
    let endChar = '}';
    if (firstBracket >= 0 && (firstBrace < 0 || firstBracket < firstBrace)) {
      start = firstBracket;
      endChar = ']';
    } else if (firstBrace >= 0) {
      start = firstBrace;
      endChar = '}';
    }
    if (start >= 0) {
      const end = cleaned.lastIndexOf(endChar);
      if (end > start) {
        return JSON.parse(cleaned.slice(start, end + 1));
      }
    }
    throw new Error('Model yanıtı geçerli JSON içermiyor.');
  }
}

export function parseRetryDelaySeconds(bodyText, attemptIndex = 0) {
  const defaults = [8, 15, 25];
  const fallback = defaults[Math.min(attemptIndex, defaults.length - 1)];
  try {
    const parsed = JSON.parse(bodyText);
    const details = parsed?.error?.details;
    if (Array.isArray(details)) {
      for (const d of details) {
        if (d?.retryDelay) {
          const m = String(d.retryDelay).match(/(\d+(?:\.\d+)?)/);
          if (m) return Math.max(4, Math.min(45, Math.ceil(parseFloat(m[1]))));
        }
      }
    }
    const msg = parsed?.error?.message || '';
    const mm = msg.match(/retry in\s+(\d+(?:\.\d+)?)\s*s/i);
    if (mm) return Math.max(4, Math.min(45, Math.ceil(parseFloat(mm[1]))));
  } catch {
    // Varsayılan
  }
  return fallback;
}

export function isDailyQuotaExhausted(bodyText) {
  const txt = String(bodyText || '').toLowerCase();
  return (
    txt.includes('perday') ||
    txt.includes('per_day') ||
    txt.includes('daily') ||
    txt.includes('requestsperday') ||
    txt.includes('generaterequestsperday') ||
    txt.includes('limit: 0') ||
    txt.includes('free-models-per-day')
  );
}

function sleepWithAbort(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('İşlem kullanıcı tarafından durduruldu.'));
      return;
    }
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('İşlem kullanıcı tarafından durduruldu.'));
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function friendlyApiError(status, bodyText, modelId = '', provider = 'ai_studio') {
  let apiMsg = '';
  try {
    const parsed = JSON.parse(bodyText);
    apiMsg = parsed?.error?.message || parsed?.detail || parsed?.message || '';
  } catch {
    apiMsg = bodyText || '';
  }
  const shortDetail = apiMsg ? ` (${String(apiMsg).slice(0, 140)})` : '';

  if (status === 400 && /API key/i.test(apiMsg)) {
    return 'API anahtarı geçersiz görünüyor. Boşluk olmadan doğru yapıştırdığınızdan emin olun.';
  }
  if (status === 401 || status === 403) {
    if (provider === 'openrouter') {
      return `OpenRouter anahtarı geçersiz veya yetkisiz (sk-or-v1-...)${shortDetail}`;
    }
    if (provider === 'nvidia_nim') {
      return `NVIDIA NIM anahtarı geçersiz veya yetkisiz (nvapi-...)${shortDetail}`;
    }
    return `API anahtarı yetkisiz veya geçersiz${shortDetail}`;
  }
  if (status === 402) {
    return `Bu model ücretli kredi gerektiriyor — ücretsiz (:free) veya openrouter/free modelini seçin${shortDetail}`;
  }
  if (status === 404) {
    return `"${modelId || 'Seçili'}" modeli bulunamadı${shortDetail}`;
  }
  if (status === 429) {
    return `Kota sınırına ulaşıldı (${modelId})${shortDetail}`;
  }
  if (status >= 500) {
    return `Sunucu geçici olarak yoğun (${status})${shortDetail}`;
  }
  return `API hatası (${status})${shortDetail}`;
}

export function getFailoverSiblingModels(primaryModel, provider = 'ai_studio', cachedModels = []) {
  const clean = normalizeModelId(primaryModel);

  if (provider === 'openrouter') {
    const liveIds = (Array.isArray(cachedModels) ? cachedModels : [])
      .map((m) => (typeof m === 'string' ? m : m?.id))
      .filter((id) => id && (id === 'openrouter/free' || id.endsWith(':free')));
    const defaults = OPENROUTER_FALLBACK_MODELS.map((m) => m.id);
    const seen = new Set([clean]);
    const out = [];
    for (const id of [...liveIds, ...defaults]) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  if (provider === 'nvidia_nim') {
    const liveIds = (Array.isArray(cachedModels) ? cachedModels : [])
      .map((m) => (typeof m === 'string' ? m : m?.id))
      .filter((id) => id && id.includes('/') && !id.endsWith(':free') && id !== 'openrouter/free');
    const defaults = NVIDIA_FALLBACK_MODELS.map((m) => m.id);
    const seen = new Set([clean]);
    const out = [];
    for (const id of [...liveIds, ...defaults]) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  const defaults = provider === 'vertex_express'
    ? ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash']
    : ['gemma-3-27b-it', 'gemma-3-12b-it', 'gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-latest'];

  const liveGood = (Array.isArray(cachedModels) ? cachedModels : [])
    .map((m) => normalizeModelId(typeof m === 'string' ? m : m?.id))
    .filter((id) => id && !id.includes('/') && (id.toLowerCase().includes('flash') || /^gemma-[34]/i.test(id)));

  const seen = new Set([clean]);
  const out = [];
  for (const id of [...defaults, ...liveGood]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

/**
 * Akıllı HTTP GET/POST:
 * - Android APK içinde NVIDIA NIM / OpenRouter / Vertex için doğrudan yerel Java HTTP (sıfır CORS!).
 * - Mac yerel sunucuda (http://localhost:8770) CORS gereken adreslerde `/api/vertex-proxy` üzerinden gider.
 * - Normal webde standart tarayıcı fetch (35 sn zaman aşımı).
 */
async function httpRequestSmart({
  targetUrl,
  method = 'POST',
  payload = null,
  headers = {},
  signal,
  preferNativeOrProxy = false,
  timeoutMs = 35000,
}) {
  const onAndroidApk = isAndroidNativeApp();
  const upperMethod = method === 'GET' ? 'GET' : 'POST';

  // 1) Android APK içinde: doğrudan yerel Java HTTP kullan (asla Mac proxy'ye düşme!)
  if (onAndroidApk && preferNativeOrProxy) {
    if (signal?.aborted) {
      throw new Error('İşlem kullanıcı tarafından durduruldu.');
    }
    const nativeRes = await nativeAndroidHttpPost({
      url: targetUrl,
      method: upperMethod,
      headers,
      payload: upperMethod === 'POST' ? payload : null,
    });
    if (signal?.aborted) {
      throw new Error('İşlem kullanıcı tarafından durduruldu.');
    }
    if (!nativeRes || typeof nativeRes.status !== 'number') {
      throw new Error('Android yerel ağ köprüsü yanıt vermedi.');
    }
    return {
      ok: Boolean(nativeRes.ok),
      status: nativeRes.status,
      rawText: String(nativeRes.rawText || ''),
      viaProxy: true,
    };
  }

  // 2) Yalnızca Mac yerel sunucusunda (http://localhost:8770): CORS proxy kullan
  if (
    !onAndroidApk &&
    preferNativeOrProxy &&
    typeof window !== 'undefined' &&
    window.location.protocol === 'http:' &&
    /^(localhost|127\.0\.0\.1)$/i.test(window.location.hostname)
  ) {
    try {
      const proxyResp = await fetch('./api/vertex-proxy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl, method: upperMethod, headers, payload }),
        signal,
      });
      if (proxyResp.status !== 404) {
        const rawText = await proxyResp.text();
        return { ok: proxyResp.ok, status: proxyResp.status, rawText, viaProxy: true };
      }
    } catch {
      // Proxy çalışmıyorsa normal fetch dene
    }
  }

  // 3) Standart tarayıcı fetch + zaman aşımı
  const timeoutCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timedOut = false;
  const timer = timeoutCtrl
    ? setTimeout(() => {
        timedOut = true;
        timeoutCtrl.abort();
      }, timeoutMs)
    : null;

  const onParentAbort = () => {
    if (timeoutCtrl) timeoutCtrl.abort();
  };
  if (signal && timeoutCtrl) {
    if (signal.aborted) timeoutCtrl.abort();
    else signal.addEventListener('abort', onParentAbort, { once: true });
  }
  const activeSignal = timeoutCtrl ? timeoutCtrl.signal : signal;

  try {
    const fetchOpts = {
      method: upperMethod,
      headers: upperMethod === 'POST' ? { 'Content-Type': 'application/json', ...headers } : { ...headers },
      signal: activeSignal,
    };
    if (upperMethod === 'POST') {
      fetchOpts.body = JSON.stringify(payload ?? {});
    }
    const resp = await fetch(targetUrl, fetchOpts);
    const rawText = await resp.text();
    return { ok: resp.ok, status: resp.status, rawText, viaProxy: false };
  } catch (err) {
    if (timedOut) {
      throw new Error('Sunucu 35 saniyede yanıt vermedi (zaman aşımı).');
    }
    if (err.name === 'AbortError') throw new Error('İşlem kullanıcı tarafından durduruldu.');
    if (preferNativeOrProxy) {
      throw new Error('Bu API tarayıcı CORS engeline takıldı — Android APK içinde doğrudan çalışır (veya tarayıcı için OpenRouter sk-or-v1-... kullanın).');
    }
    throw new Error('İnternet bağlantısı kurulamadı. Fotoğraf çevrimdışı kuyruğa alınabilir.');
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && timeoutCtrl) signal.removeEventListener('abort', onParentAbort);
  }
}

function adaptGooglePayloadForModel(modelId, payload, plainTextMode = false) {
  const cleanId = normalizeModelId(modelId);
  const gemma = isGemmaModel(cleanId);
  const genCfg = { ...(payload.generationConfig || {}) };

  if (gemma || plainTextMode) {
    delete genCfg.responseMimeType;
    delete genCfg.responseSchema;
    delete genCfg.thinkingConfig;
  } else if (supportsZeroThinkingBudget(cleanId) && !genCfg.thinkingConfig) {
    genCfg.thinkingConfig = { thinkingBudget: 0 };
  }

  return { ...payload, generationConfig: genCfg };
}

async function callOpenAICompatible({ apiKey, modelId, provider, prompt, imageDataUrl, maxTokens = 900, signal }) {
  const targetUrl = provider === 'nvidia_nim' ? NVIDIA_URL : OPENROUTER_URL;
  const headers = { Authorization: `Bearer ${apiKey}` };
  if (provider === 'openrouter') {
    headers['HTTP-Referer'] = 'https://yazili-puan-analiz.local';
    headers['X-Title'] = 'Yazili Puan Analiz';
  }

  let content;
  if (imageDataUrl) {
    content = [
      { type: 'text', text: prompt },
      { type: 'image_url', image_url: { url: imageDataUrl } },
    ];
  } else {
    content = prompt;
  }

  const payload = {
    model: modelId,
    temperature: 0,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content }],
  };

  return httpRequestSmart({
    targetUrl,
    method: 'POST',
    payload,
    headers,
    signal,
    preferNativeOrProxy: provider === 'nvidia_nim' || isAndroidNativeApp(),
    timeoutMs: 40000,
  });
}

async function callGoogleGenerateContent({ apiKey, modelId, provider = 'ai_studio', payload, plainTextMode = false, signal }) {
  const cleanId = normalizeModelId(modelId);
  const base = provider === 'vertex_express' ? VERTEX_EXPRESS_BASE : AI_STUDIO_BASE;
  const targetUrl = `${base}/${encodeURIComponent(cleanId)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const reqPayload = adaptGooglePayloadForModel(cleanId, payload, plainTextMode);
  let result = await httpRequestSmart({
    targetUrl,
    method: 'POST',
    payload: reqPayload,
    signal,
    preferNativeOrProxy: provider === 'vertex_express',
  });

  if (result.status === 400 && /(thinking|json mode|response_mime_type|response_schema)/i.test(result.rawText || '')) {
    const safePayload = adaptGooglePayloadForModel(cleanId, payload, true);
    result = await httpRequestSmart({
      targetUrl,
      method: 'POST',
      payload: safePayload,
      signal,
      preferNativeOrProxy: provider === 'vertex_express',
    });
  }

  return result;
}

export async function fetchAvailableGeminiModels(apiKey) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Önce API anahtarınızı girin.');
  }

  const detected = detectProviderFromKey(cleanKey);
  if (detected === 'github_retired') {
    throw new Error(GITHUB_RETIRED_MSG);
  }

  // 1) OpenRouter canlı ücretsiz Vision model listesi
  if (detected === 'openrouter') {
    try {
      const res = await httpRequestSmart({
        targetUrl: OPENROUTER_MODELS_URL,
        method: 'GET',
        headers: { Authorization: `Bearer ${cleanKey}` },
        preferNativeOrProxy: isAndroidNativeApp(),
        timeoutMs: 15000,
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error(friendlyApiError(res.status, res.rawText, '', 'openrouter'));
      }
      if (res.ok) {
        const data = JSON.parse(res.rawText);
        const rawList = Array.isArray(data?.data) ? data.data : [];
        const freeVision = rawList
          .filter((m) => {
            const id = String(m?.id || '');
            if (!id.endsWith(':free')) return false;
            const mods = Array.isArray(m?.architecture?.input_modalities) ? m.architecture.input_modalities : [];
            const modStr = String(m?.architecture?.modality || '');
            return mods.includes('image') || /image/i.test(modStr);
          })
          .map((m) => ({
            id: m.id,
            label: `OpenRouter — ${m.name || m.id} (Ücretsiz Vision)`,
            rank: scoreOpenRouterVisionModel(m.id),
          }))
          .sort((a, b) => b.rank - a.rank)
          .slice(0, 14)
          .map(({ id, label }) => ({ id, label }));

        if (freeVision.length > 0) {
          const seen = new Set();
          const merged = [];
          for (const item of freeVision) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            merged.push(item);
          }
          const routerFallback = OPENROUTER_FALLBACK_MODELS[OPENROUTER_FALLBACK_MODELS.length - 1];
          if (!seen.has(routerFallback.id)) merged.push(routerFallback);
          return { provider: 'openrouter', models: merged };
        }
      }
    } catch (err) {
      if (/yetkisiz|geçersiz/i.test(err.message || '')) throw err;
    }
    return { provider: 'openrouter', models: OPENROUTER_FALLBACK_MODELS };
  }

  // 2) NVIDIA NIM canlı Vision model listesi
  if (detected === 'nvidia_nim') {
    try {
      const res = await httpRequestSmart({
        targetUrl: NVIDIA_MODELS_URL,
        method: 'GET',
        headers: { Authorization: `Bearer ${cleanKey}` },
        preferNativeOrProxy: true,
        timeoutMs: 15000,
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error(friendlyApiError(res.status, res.rawText, '', 'nvidia_nim'));
      }
      if (res.ok) {
        const data = JSON.parse(res.rawText);
        const rawList = Array.isArray(data?.data) ? data.data : [];
        const visionModels = rawList
          .filter((m) => m?.id && isSuitableNvidiaVisionModel(m.id))
          .map((m) => ({
            id: m.id,
            label: `NVIDIA NIM — ${m.id} (Ücretsiz • 40/dk)`,
            rank: scoreNvidiaVisionModel(m.id),
          }))
          .sort((a, b) => b.rank - a.rank)
          .slice(0, 14)
          .map(({ id, label }) => ({ id, label }));

        if (visionModels.length > 0) {
          return { provider: 'nvidia_nim', models: visionModels };
        }
      }
    } catch (err) {
      if (/yetkisiz|geçersiz|CORS/i.test(err.message || '')) throw err;
    }
    return { provider: 'nvidia_nim', models: NVIDIA_FALLBACK_MODELS };
  }

  // 3) Google AI Studio / Vertex AI Express
  const url = `${AI_STUDIO_BASE}?key=${encodeURIComponent(cleanKey)}&pageSize=100`;
  let resp;
  try {
    resp = await fetch(url, { method: 'GET' });
  } catch {
    throw new Error('Ağ hatası: Google sunucusuna bağlanılamadı.');
  }

  const rawText = await resp.text();
  if (!resp.ok) {
    if (cleanKey.startsWith('AQ.') && [400, 401, 403, 404].includes(resp.status)) {
      return { provider: 'vertex_express', models: VERTEX_CANDIDATE_MODELS };
    }
    throw new Error(friendlyApiError(resp.status, rawText, '', 'ai_studio'));
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error('Model listesi çözümlenemedi.');
  }

  const rawModels = Array.isArray(data?.models) ? data.models : [];
  const suitable = rawModels
    .filter(isSuitableVisionModel)
    .map((m) => {
      const id = normalizeModelId(m.name);
      const extraTag = /^gemma-[34]-(31b|27b|26b)/i.test(id)
        ? ' ★ Çok Yüksek Ücretsiz Kota'
        : (id === 'gemma-3-12b-it' ? ' ★ Yüksek Kota' : '');
      const disp = m.displayName ? `${m.displayName} (${id})${extraTag}` : `${id}${extraTag}`;
      return { id, label: disp, rank: scoreModelForExamOcr(id) };
    })
    .sort((a, b) => b.rank - a.rank);

  const seen = new Set();
  const unique = [];
  for (const m of suitable) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    unique.push({ id: m.id, label: m.label });
  }

  return { provider: 'ai_studio', models: unique };
}

function buildRosterBlock(rosterHintList, privacyNoNames) {
  if (!Array.isArray(rosterHintList) || rosterHintList.length === 0) return '';
  if (privacyNoNames) {
    const nums = rosterHintList.slice(0, 350).map((s) => s.studentNo).filter(Boolean).join(', ');
    return nums ? `\n\nGEÇERLİ ÖĞRENCİ NUMARALARI: ${nums}` : '';
  }
  const compact = rosterHintList
    .slice(0, 300)
    .map((s) => `${s.studentNo}: ${s.fullName}${s.section ? ` (${s.section})` : ''}`)
    .join('\n');
  return `\n\nREFERANS SINIF LİSTESİ (Silik kurşun kalem el yazısını ve numarayı bu listeden mutlaka eşleştir):\n${compact}`;
}

function buildExamReadPrompt(exam, rosterHintList = [], privacyNoNames = false) {
  const questions = exam.questions || [];
  const qDesc = questions.map((q) => `${q.label} (max ${q.maxScore})`).join(', ');
  const totalMax = questions.reduce((a, q) => a + (Number(q.maxScore) || 0), 0);
  const rosterBlock = buildRosterBlock(rosterHintList, privacyNoNames);

  const nameRule = privacyNoNames
    ? '7. GİZLİLİK MODU: "adi_soyadi" alanını boş ("") bırak; YALNIZCA tablonun üst sağındaki "ogrenci_no", "sinif_sube" ve "eslesen_no" alanlarını oku.'
    : '7. ÇOK ÖNEMLİ — ÖĞRENCİ KİMLİĞİ: Puan tablosunun HEMEN ÜSTÜNDEKİ satırda kurşun kalemle/tükenmezle yazılmış "Adı ve Soyadı" (sol üst), "Sınıfı/Şubesi" (orta üst) ve "Öğrenci Numarası" (sağ üst) alanlarını DİKKATLE OKU! Yazı silik olsa bile görebildiğin harfleri/rakamları mutlaka yaz ve aşağıdaki REFERANS SINIF LİSTESİ ile karşılaştırıp kesin eşleşen öğrencinin numarasını "eslesen_no", tam adını "adi_soyadi" alanına yaz; yazı varken asla boş bırakma!';

  return `Sen bir Türk lise/ortaokul yazılı sınav kağıdı puan okuma uzmanısın.
Fotoğrafın ÜST SATIRINDA öğrenci bilgileri ("Adı ve Soyadı", "Sınıfı/Şubesi", "Öğrenci Numarası"), hemen ALTINDA "ÖĞRETMEN PUAN ÇİZELGESİ" tablosu bulunuyor.

BEKLENEN TABLO:
- Tam olarak ${questions.length} soru sütunu: ${qDesc}
- En sağda "TOPLAM" kutusu (tam puan: ${totalMax}).

KURALLAR:
1. "soru_puanlari" dizisi TAM OLARAK ${questions.length} elemanlı metin dizisi olsun (soldan sağa S1..S${questions.length}, ör. ["15","12","10","18","12","15"]).
2. Boş/tire(-)/çizgi(/)/X olan soru kutusuna "0", gerçekten okunamayana "?" yaz.
3. Üzeri çizilip düzeltilmiş rakamda YALNIZCA son geçerli puanı oku ve "duzeltme_var": true yap.
4. "TOPLAM" kutusu doluysa "toplam_yazili_mi": true yap ve kutuda YAZAN sayıyı aynen "toplam_metin" alanına yaz (kendin toplama!).
5. "TOPLAM" kutusu boşsa "toplam_yazili_mi": false ve "toplam_metin": "" yap.
6. Net okunduysa "guven": "yuksek", hafif belirsizse "orta", bulanıksa "dusuk" ver.
${nameRule}

SADECE geçerli tek bir JSON nesnesi döndür (başka açıklama yazma, tüm alanları doldur):
{"ogrenci_no":"342","adi_soyadi":"Örnek Ad Soyad","sinif_sube":"9-A","eslesen_no":"342","soru_puanlari":[${questions.map(() => '"0"').join(',')}],"toplam_yazili_mi":true,"toplam_metin":"0","duzeltme_var":false,"guven":"yuksek","notlar":""}${rosterBlock}`;
}

function buildCollageBatchPrompt(exam, count, rosterHintList = [], privacyNoNames = false) {
  const questions = exam.questions || [];
  const qDesc = questions.map((q) => `${q.label} (max ${q.maxScore})`).join(', ');
  const totalMax = questions.reduce((a, q) => a + (Number(q.maxScore) || 0), 0);
  const rosterBlock = buildRosterBlock(rosterHintList, privacyNoNames);
  const nameNote = privacyNoNames
    ? 'GİZLİLİK MODU: "adi_soyadi" alanını tüm kağıtlarda "" bırak; her kağıdın sağ üstündeki öğrenci numarasını ("ogrenci_no", "eslesen_no") oku.'
    : 'ÇOK ÖNEMLİ — HER KAĞIDIN KİMLİĞİNİ OKU: Her şeritte puan tablosunun HEMEN ÜSTÜNDEKİ satırda kurşun kalemle/tükenmezle yazılmış "Adı ve Soyadı" (sol üst), "Sınıfı/Şubesi" (orta üst) ve "Öğrenci Numarası" (sağ üst) vardır! Yazı silik olsa bile dikkatle okuyup REFERANS SINIF LİSTESİ ile eşleştir; her kağıt için "ogrenci_no", "adi_soyadi", "sinif_sube" ve listedeki eşleşen "eslesen_no" alanlarını MUTLAKA doldur (boş bırakma!).';

  return `Bu tek görselde üstten alta doğru lacivert "=== KAGIT #1 ===" .. "=== KAGIT #${count} ===" başlıklarıyla ayrılmış TAM OLARAK ${count} adet Türk yazılı sınav kağıdı başlığı ve puan çizelgesi bulunmaktadır.

HER KAĞITTAKİ YERLEŞİM:
- ÜST SATIR (tablonun üstünde): Sol üstte "Adı ve Soyadı", ortada "Sınıfı/Şubesi", sağ üstte "Öğrenci Numarası" (genellikle ince kurşun kalem el yazısı).
- ALT TABLO ("ÖĞRETMEN PUAN ÇİZELGESİ"): ${questions.length} soru sütunu (${qDesc}) + en sağda "TOPLAM" kutusu (tam puan: ${totalMax}).

KURALLAR:
1. "kagitlar" dizisi TAM OLARAK ${count} elemanlı olmalı; sira = 1..${count} sırasıyla her kağıdı ayrı nesne olarak döndür.
2. Her kağıtta "soru_puanlari" TAM OLARAK ${questions.length} elemanlı metin dizisi olsun (boş/tire -> "0", okunamayan -> "?").
3. Üstü çizilip düzeltilmiş puan varsa sadece son puanı yaz ve "duzeltme_var": true yap.
4. "TOPLAM" kutusu doluysa "toplam_yazili_mi": true ve kutudaki sayıyı aynen "toplam_metin" yaz (kendin toplama!); boşsa false ve "".
5. ${nameNote}

SADECE geçerli JSON nesnesi döndür (ek metin yazma):
{"kagitlar":[{"sira":1,"ogrenci_no":"342","adi_soyadi":"Örnek Ad Soyad","sinif_sube":"9-A","eslesen_no":"342","soru_puanlari":[${questions.map(() => '"0"').join(',')}],"toplam_yazili_mi":true,"toplam_metin":"0","duzeltme_var":false,"guven":"yuksek","notlar":""}]}${rosterBlock}`;
}

const SINGLE_ITEM_SCHEMA_PROPS = {
  ogrenci_no: { type: 'STRING' },
  adi_soyadi: { type: 'STRING' },
  sinif_sube: { type: 'STRING' },
  eslesen_no: { type: 'STRING' },
  soru_puanlari: { type: 'ARRAY', items: { type: 'STRING' } },
  toplam_yazili_mi: { type: 'BOOLEAN' },
  toplam_metin: { type: 'STRING' },
  duzeltme_var: { type: 'BOOLEAN' },
  guven: { type: 'STRING', enum: ['yuksek', 'orta', 'dusuk'] },
  notlar: { type: 'STRING' },
};

const READ_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: SINGLE_ITEM_SCHEMA_PROPS,
  required: Object.keys(SINGLE_ITEM_SCHEMA_PROPS),
};

const COLLAGE_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    kagitlar: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          sira: { type: 'INTEGER' },
          ...SINGLE_ITEM_SCHEMA_PROPS,
        },
        required: ['sira', ...Object.keys(SINGLE_ITEM_SCHEMA_PROPS)],
      },
    },
  },
  required: ['kagitlar'],
};

function normalizeParsedSheet(parsed, privacyNoNames = false) {
  return {
    studentNo: String(parsed?.ogrenci_no || '').trim(),
    fullName: privacyNoNames ? '' : String(parsed?.adi_soyadi || '').trim(),
    section: String(parsed?.sinif_sube || '').trim(),
    matchedNoHint: String(parsed?.eslesen_no || '').trim(),
    rawScores: Array.isArray(parsed?.soru_puanlari) ? parsed.soru_puanlari : [],
    rawWrittenTotal: parsed?.toplam_yazili_mi ? String(parsed?.toplam_metin || '').trim() : null,
    hadCorrection: Boolean(parsed?.duzeltme_var),
    aiConfidence: ['yuksek', 'orta', 'dusuk'].includes(parsed?.guven) ? parsed.guven : 'orta',
    notes: String(parsed?.notlar || '').trim(),
  };
}

export function extractTextFromProviderResponse(rawText, provider, { allowReasoningFallback = false } = {}) {
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`Sunucudan geçersiz yanıt alındı (JSON değil): "${String(rawText || '').slice(0, 80)}"`);
  }

  if (data && typeof data === 'object' && data.error) {
    const errMsg = typeof data.error === 'string' ? data.error : (data.error.message || JSON.stringify(data.error));
    throw new Error(`Sunucu hatası: ${String(errMsg).slice(0, 140)}`);
  }

  if (provider === 'openrouter' || provider === 'nvidia_nim') {
    const msg = data?.choices?.[0]?.message;
    if (!msg) {
      throw new Error('Sunucu yanıtında AI mesajı (choices) bulunamadı.');
    }
    let contentText = '';
    if (typeof msg.content === 'string') {
      contentText = msg.content.trim();
    } else if (Array.isArray(msg.content)) {
      contentText = msg.content
        .map((p) => (typeof p === 'string' ? p : (p?.text || '')))
        .join('')
        .trim();
    }
    if (contentText) return contentText;

    const reasoningText = String(msg.reasoning_content || msg.reasoning || '').trim();
    if (allowReasoningFallback && reasoningText) return reasoningText;
    if (reasoningText && (reasoningText.includes('"soru_puanlari"') || reasoningText.includes('"kagitlar"'))) {
      return reasoningText;
    }
    return '';
  }

  const parts = data?.candidates?.[0]?.content?.parts;
  if (Array.isArray(parts) && parts.length > 0) {
    const normalParts = parts.filter((p) => !p?.thought && typeof p?.text === 'string').map((p) => p.text);
    const joined = normalParts.join('').trim();
    if (joined) return joined;
    if (allowReasoningFallback) {
      return parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('').trim();
    }
  }
  return '';
}

function resolveInitialModelForProvider(model, activeProvider, cachedModels) {
  const clean = normalizeModelId(model);
  const cachedIds = (Array.isArray(cachedModels) ? cachedModels : [])
    .map((m) => (typeof m === 'string' ? m : m?.id))
    .filter(Boolean);

  if (activeProvider === 'openrouter') {
    if (clean === 'openrouter/free' || (clean.includes('/') && clean.endsWith(':free'))) return clean;
    const cachedValid = cachedIds.find((id) => id === 'openrouter/free' || id.endsWith(':free'));
    return cachedValid || OPENROUTER_FALLBACK_MODELS[0].id;
  }
  if (activeProvider === 'nvidia_nim') {
    if (clean.includes('/') && !clean.endsWith(':free') && clean !== 'openrouter/free') return clean;
    const cachedValid = cachedIds.find((id) => id.includes('/') && !id.endsWith(':free') && id !== 'openrouter/free');
    return cachedValid || NVIDIA_FALLBACK_MODELS[0].id;
  }
  if (activeProvider === 'vertex_express') {
    if (clean === 'gemini-flash-latest' || isGemmaModel(clean) || clean.includes('/')) {
      return 'gemini-2.5-flash-lite';
    }
    return clean;
  }
  if (clean.includes('/')) return 'gemma-3-27b-it';
  return clean;
}

async function executeVisionRequestWithFailover({
  apiKey,
  model,
  apiProvider,
  cachedModels,
  prompt,
  imageDataUrl,
  maxTokens,
  responseSchema,
  maxRateLimitRetries = 2,
  onRetryWait,
  onModelResolved,
  signal,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('API anahtarı girilmemiş. Sağ üstteki Ayarlar simgesinden ekleyin.');
  }

  const keyProvider = detectProviderFromKey(cleanKey);
  if (keyProvider === 'github_retired') {
    throw new Error(GITHUB_RETIRED_MSG);
  }

  const activeProvider =
    keyProvider === 'openrouter' || keyProvider === 'nvidia_nim'
      ? keyProvider
      : (apiProvider === 'vertex_express' || apiProvider === 'ai_studio' ? apiProvider : keyProvider);

  const activeModel = resolveInitialModelForProvider(model, activeProvider, cachedModels);
  const siblings = getFailoverSiblingModels(activeModel, activeProvider, cachedModels);
  const candidateModels = [activeModel, ...siblings].slice(0, 6);

  let googlePayload = null;
  if (activeProvider === 'ai_studio' || activeProvider === 'vertex_express') {
    const { mimeType, base64 } = extractBase64Payload(imageDataUrl);
    googlePayload = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: prompt },
            { inlineData: { mimeType, data: base64 } },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: maxTokens,
        responseMimeType: 'application/json',
        responseSchema,
      },
    };
  }

  let lastRes = null;
  let lastErr = null;
  let rpmWaitsUsed = 0;

  for (let idx = 0; idx < candidateModels.length; idx++) {
    const tryModel = candidateModels[idx];
    if (idx > 0) {
      if (typeof onRetryWait === 'function') {
        onRetryWait(1, idx, candidateModels.length - 1, 'yedek_model', tryModel);
      }
      await sleepWithAbort(450, signal);
    }

    try {
      let res;
      if (activeProvider === 'openrouter' || activeProvider === 'nvidia_nim') {
        res = await callOpenAICompatible({
          apiKey: cleanKey,
          modelId: tryModel,
          provider: activeProvider,
          prompt,
          imageDataUrl,
          maxTokens,
          signal,
        });
      } else {
        res = await callGoogleGenerateContent({
          apiKey: cleanKey,
          modelId: tryModel,
          provider: activeProvider,
          payload: googlePayload,
          plainTextMode: isGemmaModel(tryModel),
          signal,
        });
      }

      lastRes = res;
      lastErr = null;

      if (res.ok) {
        const text = extractTextFromProviderResponse(res.rawText, activeProvider);
        if (!text) {
          throw new Error(`Model (${tryModel}) boş yanıt döndürdü.`);
        }
        if (tryModel !== activeModel && typeof onModelResolved === 'function') {
          onModelResolved(tryModel, null, activeProvider);
        }
        return { text, resolvedModel: tryModel };
      }

      if (res.status === 429) {
        if (isDailyQuotaExhausted(res.rawText) || idx + 1 < candidateModels.length) {
          continue;
        }
        if (rpmWaitsUsed < maxRateLimitRetries) {
          rpmWaitsUsed++;
          const waitSec = parseRetryDelaySeconds(res.rawText, rpmWaitsUsed - 1);
          for (let rem = waitSec; rem > 0; rem--) {
            if (typeof onRetryWait === 'function') {
              onRetryWait(rem, rpmWaitsUsed, maxRateLimitRetries, 'kota', tryModel);
            }
            await sleepWithAbort(1000, signal);
          }
          idx--;
          continue;
        }
        continue;
      }

      if (res.status === 500 && activeProvider === 'ai_studio' && !isGemmaModel(tryModel)) {
        const relaxedRes = await callGoogleGenerateContent({
          apiKey: cleanKey,
          modelId: tryModel,
          provider: activeProvider,
          payload: googlePayload,
          plainTextMode: true,
          signal,
        });
        if (relaxedRes.ok) {
          const text = extractTextFromProviderResponse(relaxedRes.rawText, activeProvider);
          if (text) return { text, resolvedModel: tryModel };
        }
        lastRes = relaxedRes;
      }

      // 400 (görsel desteklemeyen model) / 402 / 404 / 5xx durumlarında sıradaki yedek modele geç
      if (res.status >= 500 || res.status === 404 || res.status === 402 || res.status === 400) {
        continue;
      }
      break;
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      if (idx + 1 < candidateModels.length) continue;
      throw err;
    }
  }

  if (lastRes && !lastRes.ok) {
    throw new Error(friendlyApiError(lastRes.status, lastRes.rawText, activeModel, activeProvider));
  }
  throw lastErr || new Error('Model yanıt vermedi.');
}

export async function readExamSheetWithGemini({
  apiKey,
  model = 'gemma-3-27b-it',
  apiProvider = 'auto',
  cachedModels = [],
  imageDataUrl,
  exam,
  rosterHintList = [],
  privacyNoNames = false,
  maxRateLimitRetries = 2,
  onRetryWait,
  signal,
  onModelResolved,
}) {
  const prompt = buildExamReadPrompt(exam, rosterHintList, privacyNoNames);
  const { text, resolvedModel } = await executeVisionRequestWithFailover({
    apiKey,
    model,
    apiProvider,
    cachedModels,
    prompt,
    imageDataUrl,
    maxTokens: 1000,
    responseSchema: READ_RESPONSE_SCHEMA,
    maxRateLimitRetries,
    onRetryWait,
    onModelResolved,
    signal,
  });

  if (!text) {
    throw new Error('Model boş yanıt döndürdü. Fotoğrafı daha net çekip deneyin.');
  }
  const parsed = extractJsonFromText(text);
  return { ...normalizeParsedSheet(parsed, privacyNoNames), usedModel: resolvedModel };
}

export async function readExamBatchCollageWithGemini({
  apiKey,
  model = 'gemma-3-27b-it',
  apiProvider = 'auto',
  cachedModels = [],
  collageDataUrl,
  sheetCount,
  exam,
  rosterHintList = [],
  privacyNoNames = false,
  onRetryWait,
  signal,
  onModelResolved,
}) {
  const prompt = buildCollageBatchPrompt(exam, sheetCount, rosterHintList, privacyNoNames);
  const { text, resolvedModel } = await executeVisionRequestWithFailover({
    apiKey,
    model,
    apiProvider,
    cachedModels,
    prompt,
    imageDataUrl: collageDataUrl,
    maxTokens: Math.max(1800, sheetCount * 420),
    responseSchema: COLLAGE_RESPONSE_SCHEMA,
    maxRateLimitRetries: 2,
    onRetryWait,
    onModelResolved,
    signal,
  });

  if (!text) {
    throw new Error('Toplu kolaj yanıtı boş döndü.');
  }
  const parsed = extractJsonFromText(text);
  const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.kagitlar) ? parsed.kagitlar : null);
  if (!arr || arr.length === 0) {
    throw new Error('Kolaj yanıtında kağıt dizisi bulunamadı.');
  }

  const out = new Array(sheetCount).fill(null);
  arr.forEach((item, i) => {
    const pos = Number.isInteger(item?.sira) && item.sira >= 1 && item.sira <= sheetCount ? item.sira - 1 : i;
    if (pos >= 0 && pos < sheetCount && !out[pos]) {
      out[pos] = { ...normalizeParsedSheet(item, privacyNoNames), usedModel: resolvedModel };
    }
  });
  return out;
}

export async function testGeminiConnection(apiKey, model = 'gemma-3-27b-it') {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    return { ok: false, message: 'Lütfen önce API anahtarınızı yapıştırın.', models: [] };
  }

  const t0 = performance.now();
  const keyProvider = detectProviderFromKey(cleanKey);

  if (keyProvider === 'github_retired') {
    return { ok: false, message: GITHUB_RETIRED_MSG, models: [] };
  }

  // 1) OpenRouter (`sk-or-v1-...`) veya NVIDIA NIM (`nvapi-...`)
  if (keyProvider === 'openrouter' || keyProvider === 'nvidia_nim') {
    let modelsList = keyProvider === 'nvidia_nim' ? NVIDIA_FALLBACK_MODELS : OPENROUTER_FALLBACK_MODELS;
    try {
      const fetched = await fetchAvailableGeminiModels(cleanKey);
      if (Array.isArray(fetched?.models) && fetched.models.length > 0) {
        modelsList = fetched.models;
      }
    } catch (err) {
      if (/yetkisiz|geçersiz|CORS/i.test(err.message || '')) {
        return { ok: false, message: err.message, models: [] };
      }
    }

    const preferDedicated = keyProvider === 'openrouter' && model === 'openrouter/free' && modelsList[0]?.id !== 'openrouter/free';
    const reqModel = (!preferDedicated && modelsList.some((m) => m.id === model)) ? model : modelsList[0].id;
    const candidates = [reqModel, ...modelsList.map((m) => m.id).filter((id) => id !== reqModel)].slice(0, 4);
    const errors = [];

    for (const cand of candidates) {
      try {
        const res = await callOpenAICompatible({
          apiKey: cleanKey,
          modelId: cand,
          provider: keyProvider,
          prompt: 'Sadece OK yaz.',
          imageDataUrl: null,
          maxTokens: 120,
        });
        if (res.ok) {
          let replyText = '';
          try {
            replyText = extractTextFromProviderResponse(res.rawText, keyProvider, { allowReasoningFallback: true });
          } catch (parseErr) {
            errors.push(`${cand}: ${parseErr.message}`);
            continue;
          }
          if (!replyText || !replyText.trim()) {
            errors.push(`${cand}: Boş yanıt döndü`);
            continue;
          }
          const ms = Math.round(performance.now() - t0);
          const lbl = keyProvider === 'nvidia_nim'
            ? 'NVIDIA NIM (Ücretsiz • 40 istek/dk)'
            : 'OpenRouter (Ücretsiz • 6\'lı Kolajla 300 kağıt/gün)';
          return {
            ok: true,
            message: `Bağlantı doğrulandı! ${lbl} • ${cand} (${ms} ms)`,
            models: modelsList,
            resolvedModel: cand,
            resolvedProvider: keyProvider,
          };
        }
        errors.push(`${cand}: HTTP ${res.status}`);
        if (res.status === 401 || res.status === 403) {
          return {
            ok: false,
            message: friendlyApiError(res.status, res.rawText, cand, keyProvider),
            models: modelsList,
          };
        }
      } catch (err) {
        return { ok: false, message: err.message, models: modelsList };
      }
    }
    return {
      ok: false,
      message: `Modeller yanıt vermedi (${errors.join(' • ')})`,
      models: modelsList,
    };
  }

  // 2) Google AI Studio (`AIza...`) veya Vertex AI Express (`AQ....`)
  const testPayload = {
    contents: [{ role: 'user', parts: [{ text: 'Sadece OK yaz.' }] }],
    generationConfig: { maxOutputTokens: 64, temperature: 0 },
  };
  const requestedModel = normalizeModelId(model);
  const tryOrder = cleanKey.startsWith('AQ.') ? ['vertex_express', 'ai_studio'] : ['ai_studio'];

  const perModelLog = [];
  let lastErrorMsg = '';
  let discoveredModels = [];

  for (const provider of tryOrder) {
    let modelsForProvider = [];
    if (provider === 'ai_studio') {
      try {
        const fetched = await fetchAvailableGeminiModels(cleanKey);
        if (fetched.provider === 'ai_studio' && fetched.models.length > 0) {
          modelsForProvider = fetched.models;
          discoveredModels = fetched.models;
        }
      } catch (err) {
        lastErrorMsg = err.message;
        continue;
      }
    } else {
      modelsForProvider = VERTEX_CANDIDATE_MODELS;
    }

    const candidates = [];
    const pushIfNew = (id) => {
      if (id && !candidates.includes(id)) candidates.push(id);
    };

    const reqClean = provider === 'vertex_express' && (requestedModel === 'gemini-flash-latest' || isGemmaModel(requestedModel))
      ? 'gemini-2.5-flash-lite'
      : requestedModel;
    if (modelsForProvider.some((m) => m.id === reqClean)) {
      pushIfNew(reqClean);
    }

    if (provider === 'ai_studio') {
      for (const mustTry of ['gemma-4-31b-it', 'gemma-3-27b-it', 'gemma-3-12b-it', 'gemini-2.5-flash-lite', 'gemini-2.5-flash']) {
        if (modelsForProvider.some((m) => m.id === mustTry)) pushIfNew(mustTry);
      }
    }
    for (const m of modelsForProvider.slice(0, 6)) {
      pushIfNew(m.id);
    }

    for (const candModel of candidates) {
      try {
        const res = await callGoogleGenerateContent({
          apiKey: cleanKey,
          modelId: candModel,
          provider,
          payload: testPayload,
          plainTextMode: true,
        });
        if (res.ok) {
          let replyText = '';
          try {
            replyText = extractTextFromProviderResponse(res.rawText, provider, { allowReasoningFallback: true });
          } catch (parseErr) {
            perModelLog.push(`${candModel}: Geçersiz yanıt`);
            lastErrorMsg = parseErr.message;
            continue;
          }
          if (!replyText || !replyText.trim()) {
            perModelLog.push(`${candModel}: Boş yanıt`);
            lastErrorMsg = 'Model boş yanıt döndürdü.';
            continue;
          }
          const ms = Math.round(performance.now() - t0);
          const providerLabel = provider === 'vertex_express' ? 'Vertex AI Express (AQ.)' : 'Google AI Studio';
          const proxyTag = res.viaProxy ? ' • Yerel Köprü' : '';
          return {
            ok: true,
            message: `Bağlantı doğrulandı! ${providerLabel} • ${candModel} (${ms} ms${proxyTag})`,
            models: modelsForProvider,
            resolvedModel: candModel,
            resolvedProvider: provider,
          };
        }
        perModelLog.push(`${candModel}: ${res.status}`);
        lastErrorMsg = friendlyApiError(res.status, res.rawText, candModel, provider);
        if (res.status === 401 || res.status === 403) break;
      } catch (err) {
        lastErrorMsg = err.message;
        break;
      }
    }
  }

  const diag = perModelLog.length > 0 ? ` [${perModelLog.join(', ')}]` : '';
  return {
    ok: false,
    message: `${lastErrorMsg || 'Bağlantı başarısız.'}${diag}`,
    models: discoveredModels,
  };
}
