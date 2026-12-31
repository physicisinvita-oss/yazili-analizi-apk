/**
 * Çok Sağlayıcılı Görsel Okuma Motoru:
 * 1) Google AI Studio (`AIza...`)    -> Gemma 3 27B (~14.400/gün), Gemini 2.5 Flash-Lite, Gemini 2.5 Flash
 * 2) GitHub Models (`github_pat_...` / `ghp_...`) -> GPT-4.1-mini (150/gün) + GPT-4o-mini (150/gün) + GPT-4.1-nano (150/gün) — 0 Kredi Kartı!
 * 3) OpenRouter (`sk-or-v1-...`)     -> Ücretsiz Vision modelleri (50/gün × 6 kolaj = 300/gün)
 * 4) Vertex AI Express (`AQ....`)    -> Gemini 2.5 Flash / Lite
 *
 * Tek kağıt + 6'lı Toplu Kolaj Okuma (1 istek = 6 kağıt) ve otomatik 429/500/503 model geçişi destekler.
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

const GITHUB_MODELS = [
  { id: 'openai/gpt-4.1-mini', label: 'GitHub — GPT-4.1-mini Vision (150/gün • 3\'lü Kolajla 450/gün)' },
  { id: 'openai/gpt-4o-mini', label: 'GitHub — GPT-4o-mini Vision (150/gün • 3\'lü Kolajla 450/gün)' },
  { id: 'openai/gpt-4.1-nano', label: 'GitHub — GPT-4.1-nano Vision (150/gün • En Hızlı)' },
];

const OPENROUTER_MODELS = [
  { id: 'openrouter/free', label: 'OpenRouter — Ücretsiz Otomatik Vision (50/gün • Kolajla 300/gün)' },
  { id: 'google/gemma-3-27b-it:free', label: 'OpenRouter — Gemma 3 27B Vision (Ücretsiz)' },
  { id: 'qwen/qwen2.5-vl-72b-instruct:free', label: 'OpenRouter — Qwen 2.5 VL 72B (Ücretsiz)' },
];

const VERTEX_CANDIDATE_MODELS = [
  { id: 'gemini-2.5-flash-lite', label: 'Vertex AI — Gemini 2.5 Flash-Lite (En Hızlı)' },
  { id: 'gemini-2.5-flash', label: 'Vertex AI — Gemini 2.5 Flash (Dengeli & Çok Doğru)' },
  { id: 'gemini-2.5-pro', label: 'Vertex AI — Gemini 2.5 Pro (Yavaş — Zor El Yazısı)' },
  { id: 'gemini-2.0-flash', label: 'Vertex AI — Gemini 2.0 Flash' },
];

const AI_STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google/models';
const GITHUB_MODELS_URL = 'https://models.github.ai/inference/chat/completions';
const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

export function detectProviderFromKey(apiKey) {
  const k = String(apiKey || '').trim();
  if (/^(github_pat_|ghp_|gho_|ghu_)/i.test(k)) return 'github_models';
  if (/^sk-or-/i.test(k)) return 'openrouter';
  if (k.startsWith('AQ.')) return 'vertex_express';
  return 'ai_studio';
}

export function normalizeModelId(model) {
  return String(model || '').trim().replace(/^models\//i, '') || 'gemma-3-27b-it';
}

export function isGemmaModel(modelId) {
  return /^gemma-/i.test(normalizeModelId(modelId));
}

function supportsZeroThinkingBudget(modelId) {
  const s = normalizeModelId(modelId).toLowerCase();
  if (isGemmaModel(s) || s.includes('pro') || s.includes('2.0')) return false;
  return s.includes('2.5-flash') || s.includes('flash-latest') || /gemini-[3-9].*flash/.test(s);
}

function scoreModelForExamOcr(id) {
  const s = id.toLowerCase();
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
    txt.includes('limit: 0')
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
    apiMsg = parsed?.error?.message || parsed?.message || '';
  } catch {
    apiMsg = bodyText || '';
  }
  const shortDetail = apiMsg ? ` (${apiMsg.slice(0, 140)})` : '';

  if (status === 400 && /API key/i.test(apiMsg)) {
    return 'API anahtarı geçersiz görünüyor. Boşluk olmadan doğru yapıştırdığınızdan emin olun.';
  }
  if (status === 401 || status === 403) {
    if (provider === 'github_models') {
      return `GitHub token yetkisiz (Token oluştururken "Models: Read" iznini açmalısınız)${shortDetail}`;
    }
    return `API anahtarı yetkisiz veya geçersiz${shortDetail}`;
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
  if (provider === 'github_models') {
    return GITHUB_MODELS.map((m) => m.id).filter((id) => id !== clean);
  }
  if (provider === 'openrouter') {
    return OPENROUTER_MODELS.map((m) => m.id).filter((id) => id !== clean);
  }
  const defaults = provider === 'vertex_express'
    ? ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash']
    : ['gemma-3-27b-it', 'gemma-3-12b-it', 'gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-latest'];

  const liveGood = (Array.isArray(cachedModels) ? cachedModels : [])
    .map((m) => normalizeModelId(typeof m === 'string' ? m : m?.id))
    .filter((id) => id && (id.toLowerCase().includes('flash') || /^gemma-3-(27b|12b|4b)-it$/i.test(id)));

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
 * Akıllı HTTP POST:
 * - Android APK'da GitHub Models / Vertex için doğrudan yerel Java HTTP (sıfır CORS!).
 * - Mac yerel sunucuda CORS gereken adreslerde `/api/vertex-proxy` üzerinden gider.
 * - Normal webde standart tarayıcı fetch (24 sn zaman aşımı).
 */
async function postJsonSmart({
  targetUrl,
  payload,
  headers = {},
  signal,
  preferNativeOrProxy = false,
  timeoutMs = 30000,
}) {
  const onAndroidApk = isAndroidNativeApp();

  // 1) Android APK içinde: doğrudan yerel Java HTTP kullan (sıfır CORS, asla Mac proxy'ye düşme!)
  if (onAndroidApk && preferNativeOrProxy) {
    const nativeRes = await nativeAndroidHttpPost({ url: targetUrl, headers, payload });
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
        body: JSON.stringify({ url: targetUrl, headers, payload }),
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
    const resp = await fetch(targetUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: activeSignal,
    });
    const rawText = await resp.text();
    return { ok: resp.ok, status: resp.status, rawText, viaProxy: false };
  } catch (err) {
    if (timedOut) {
      throw new Error('Sunucu 24 saniyede yanıt vermedi (zaman aşımı).');
    }
    if (err.name === 'AbortError') throw new Error('İşlem kullanıcı tarafından durduruldu.');
    if (preferNativeOrProxy) {
      throw new Error('GitHub Models tarayıcı CORS engeline takıldı — Android APK veya Mac yerel başlatıcı (baslat_yerel.command) içinde doğrudan çalışır.');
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

async function callOpenAICompatible({ apiKey, modelId, provider, prompt, imageDataUrl, maxTokens = 500, jsonObjectMode = false, signal }) {
  const targetUrl = provider === 'github_models' ? GITHUB_MODELS_URL : OPENROUTER_URL;
  const headers = { Authorization: `Bearer ${apiKey}` };
  if (provider === 'openrouter') {
    headers['X-Title'] = 'Yazili Puan Analiz';
  }

  const contentParts = [{ type: 'text', text: prompt }];
  if (imageDataUrl) {
    contentParts.push({
      type: 'image_url',
      image_url: { url: imageDataUrl, detail: 'high' },
    });
  }

  const payload = {
    model: modelId,
    temperature: 0,
    max_tokens: maxTokens,
    messages: [{ role: 'user', content: contentParts }],
  };
  if (jsonObjectMode && provider === 'github_models') {
    payload.response_format = { type: 'json_object' };
  }

  return postJsonSmart({
    targetUrl,
    payload,
    headers,
    signal,
    preferNativeOrProxy: provider === 'github_models',
  });
}

async function callGoogleGenerateContent({ apiKey, modelId, provider = 'ai_studio', payload, plainTextMode = false, signal }) {
  const cleanId = normalizeModelId(modelId);
  const base = provider === 'vertex_express' ? VERTEX_EXPRESS_BASE : AI_STUDIO_BASE;
  const targetUrl = `${base}/${encodeURIComponent(cleanId)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const reqPayload = adaptGooglePayloadForModel(cleanId, payload, plainTextMode);
  let result = await postJsonSmart({
    targetUrl,
    payload: reqPayload,
    signal,
    preferNativeOrProxy: provider === 'vertex_express',
  });

  if (result.status === 400 && /(thinking|json mode|response_mime_type|response_schema)/i.test(result.rawText || '')) {
    const safePayload = adaptGooglePayloadForModel(cleanId, payload, true);
    result = await postJsonSmart({
      targetUrl,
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
  if (detected === 'github_models') {
    return { provider: 'github_models', models: GITHUB_MODELS };
  }
  if (detected === 'openrouter') {
    return { provider: 'openrouter', models: OPENROUTER_MODELS };
  }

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
      const extraTag = id === 'gemma-3-27b-it'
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
    const nums = rosterHintList.slice(0, 160).map((s) => s.studentNo).filter(Boolean).join(', ');
    return nums ? `\n\nGEÇERLİ ÖĞRENCİ NUMARALARI: ${nums}` : '';
  }
  const compact = rosterHintList
    .slice(0, 120)
    .map((s) => `${s.studentNo}: ${s.fullName}${s.section ? ` (${s.section})` : ''}`)
    .join('\n');
  return `\n\nREFERANS SINIF LİSTESİ (Öğrenci el yazısını eşleştirmek için):\n${compact}`;
}

function buildExamReadPrompt(exam, rosterHintList = [], privacyNoNames = false) {
  const questions = exam.questions || [];
  const qDesc = questions.map((q) => `${q.label} (max ${q.maxScore})`).join(', ');
  const totalMax = questions.reduce((a, q) => a + (Number(q.maxScore) || 0), 0);
  const rosterBlock = buildRosterBlock(rosterHintList, privacyNoNames);

  const nameRule = privacyNoNames
    ? '7. GİZLİLİK MODU: "adi_soyadi" alanını boş ("") bırak; YALNIZCA "ogrenci_no", "sinif_sube" ve "eslesen_no" oku.'
    : '7. Öğrencinin el yazısı "ogrenci_no", "adi_soyadi", "sinif_sube" alanlarını oku; referans listeden eşleşen numarayı "eslesen_no" alanına yaz.';

  return `Sen bir Türk lise/ortaokul yazılı sınav kağıdı puan okuma uzmanısın.
Fotoğrafta öğrenci bilgileri (Adı Soyadı, Sınıf/Şube, Öğrenci No) ve "ÖĞRETMEN PUAN ÇİZELGESİ" tablosu bulunuyor.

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

SADECE geçerli tek bir JSON nesnesi döndür (başka açıklama yazma):
{"ogrenci_no":"","adi_soyadi":"","sinif_sube":"","eslesen_no":"","soru_puanlari":[${questions.map(() => '"0"').join(',')}],"toplam_yazili_mi":false,"toplam_metin":"","duzeltme_var":false,"guven":"yuksek","notlar":""}${rosterBlock}`;
}

function buildCollageBatchPrompt(exam, count, rosterHintList = [], privacyNoNames = false) {
  const questions = exam.questions || [];
  const qDesc = questions.map((q) => `${q.label} (max ${q.maxScore})`).join(', ');
  const totalMax = questions.reduce((a, q) => a + (Number(q.maxScore) || 0), 0);
  const rosterBlock = buildRosterBlock(rosterHintList, privacyNoNames);
  const nameNote = privacyNoNames
    ? 'GİZLİLİK MODU: "adi_soyadi" alanını tüm kağıtlarda "" bırak; sadece öğrenci no oku.'
    : 'Her kağıttaki "ogrenci_no", "adi_soyadi", "sinif_sube" ve referans listeden "eslesen_no" bilgilerini oku.';

  return `Bu tek görselde üstten alta doğru lacivert başlıklarla ayrılmış TAM OLARAK ${count} adet yazılı sınav puan çizelgesi (KAGIT #1 .. KAGIT #${count}) bulunmaktadır.

HER KAĞITTAKİ TABLO YAPISI:
- ${questions.length} soru sütunu: ${qDesc}
- En sağda "TOPLAM" kutusu (tam puan: ${totalMax}).

KURALLAR:
1. "kagitlar" dizisi TAM OLARAK ${count} elemanlı olmalı; sira = 1..${count} sırasıyla her kağıdı ayrı nesne olarak döndür.
2. Her kağıtta "soru_puanlari" TAM OLARAK ${questions.length} elemanlı metin dizisi olsun (boş/tire -> "0", okunamayan -> "?").
3. Üstü çizilip düzeltilmiş puan varsa sadece son puanı yaz ve "duzeltme_var": true yap.
4. "TOPLAM" kutusu doluysa "toplam_yazili_mi": true ve kutudaki sayıyı aynen "toplam_metin" yaz (kendin toplama!); boşsa false ve "".
5. ${nameNote}

SADECE geçerli JSON nesnesi döndür (ek metin yazma):
{"kagitlar":[{"sira":1,"ogrenci_no":"","adi_soyadi":"","sinif_sube":"","eslesen_no":"","soru_puanlari":[${questions.map(() => '"0"').join(',')}],"toplam_yazili_mi":false,"toplam_metin":"","duzeltme_var":false,"guven":"yuksek","notlar":""}]}${rosterBlock}`;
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

function extractTextFromProviderResponse(rawText, provider) {
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`Sunucudan beklenmeyen yanıt alındı: "${String(rawText || '').slice(0, 80)}"`);
  }
  if (provider === 'github_models' || provider === 'openrouter') {
    return data?.choices?.[0]?.message?.content || '';
  }
  return data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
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
  let activeProvider =
    keyProvider === 'github_models' || keyProvider === 'openrouter'
      ? keyProvider
      : (apiProvider === 'vertex_express' || apiProvider === 'ai_studio' ? apiProvider : keyProvider);

  let activeModel = normalizeModelId(model);
  if (activeProvider === 'github_models' && !GITHUB_MODELS.some((m) => m.id === activeModel)) {
    activeModel = GITHUB_MODELS[0].id;
  } else if (activeProvider === 'openrouter' && !activeModel.includes('/')) {
    activeModel = OPENROUTER_MODELS[0].id;
  } else if (activeProvider === 'vertex_express' && (activeModel === 'gemini-flash-latest' || isGemmaModel(activeModel) || activeModel.includes('/'))) {
    activeModel = 'gemini-2.5-flash-lite';
  } else if (activeProvider === 'ai_studio' && activeModel.includes('/')) {
    activeModel = 'gemma-3-27b-it';
  }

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
      if (activeProvider === 'github_models' || activeProvider === 'openrouter') {
        res = await callOpenAICompatible({
          apiKey: cleanKey,
          modelId: tryModel,
          provider: activeProvider,
          prompt,
          imageDataUrl,
          maxTokens,
          jsonObjectMode: true,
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
        if (tryModel !== activeModel && typeof onModelResolved === 'function') {
          onModelResolved(tryModel, null, activeProvider);
        }
        return { text: extractTextFromProviderResponse(res.rawText, activeProvider), resolvedModel: tryModel };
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
          return { text: extractTextFromProviderResponse(relaxedRes.rawText, activeProvider), resolvedModel: tryModel };
        }
        lastRes = relaxedRes;
      }

      if (res.status >= 500 || res.status === 404) {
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
  const { text } = await executeVisionRequestWithFailover({
    apiKey,
    model,
    apiProvider,
    cachedModels,
    prompt,
    imageDataUrl,
    maxTokens: 400,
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
  return normalizeParsedSheet(parsed, privacyNoNames);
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
  const { text } = await executeVisionRequestWithFailover({
    apiKey,
    model,
    apiProvider,
    cachedModels,
    prompt,
    imageDataUrl: collageDataUrl,
    maxTokens: Math.max(950, sheetCount * 240),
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
      out[pos] = normalizeParsedSheet(item, privacyNoNames);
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

  // 1) GitHub Models (`github_pat_...` / `ghp_...`) veya OpenRouter (`sk-or-...`)
  if (keyProvider === 'github_models' || keyProvider === 'openrouter') {
    const modelsList = keyProvider === 'github_models' ? GITHUB_MODELS : OPENROUTER_MODELS;
    const reqModel = modelsList.some((m) => m.id === model) ? model : modelsList[0].id;
    const candidates = [reqModel, ...modelsList.map((m) => m.id).filter((id) => id !== reqModel)];
    const errors = [];

    for (const cand of candidates) {
      try {
        const res = await callOpenAICompatible({
          apiKey: cleanKey,
          modelId: cand,
          provider: keyProvider,
          prompt: 'Sadece OK yaz.',
          imageDataUrl: null,
          maxTokens: 12,
        });
        if (res.ok) {
          const ms = Math.round(performance.now() - t0);
          const lbl = keyProvider === 'github_models' ? 'GitHub Models (150+150/gün Ücretsiz)' : 'OpenRouter (Ücretsiz)';
          return {
            ok: true,
            message: `Bağlantı başarılı! ${lbl} • ${cand} (${ms} ms)`,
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
    generationConfig: { maxOutputTokens: 12, temperature: 0 },
  };
  const requestedModel = normalizeModelId(model);
  // AIza... kesin AI Studio'dur; Vertex'e boşuna düşüp hata mesajını bozma!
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

    // AI Studio'da yüksek kotalı Gemma 3 modellerini HER ZAMAN mutlaka test listesine koy!
    if (provider === 'ai_studio') {
      for (const mustTry of ['gemma-3-27b-it', 'gemma-3-12b-it', 'gemini-2.5-flash-lite', 'gemini-2.5-flash']) {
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
          const ms = Math.round(performance.now() - t0);
          const providerLabel = provider === 'vertex_express' ? 'Vertex AI Express (AQ.)' : 'Google AI Studio';
          const proxyTag = res.viaProxy ? ' • Yerel Köprü' : '';
          return {
            ok: true,
            message: `Bağlantı başarılı! ${providerLabel} • ${candModel} (${ms} ms${proxyTag})`,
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
