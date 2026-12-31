/**
 * Gemini Vision API + Gemma 3 Multimodal (Yüksek Ücretsiz Kota) + Vertex AI Express (`AQ.`).
 * - Google AI Studio (`AIza...`): gemini-2.5-flash, gemini-2.5-flash-lite + yüksek kotalı gemma-3-27b-it (~14.400/gün!).
 * - Tek kağıt okuma + 6'lı Toplu Kolaj Okuma (1 API isteği = 6 yazılı kağıdı -> 6x kota tasarrufu!).
 * - HTTP 429 (kota) veya 500/503 (yoğunluk) durumunda otomatik olarak kardeş Flash + Gemma 3 modellerine geçer.
 */

import { extractBase64Payload } from './image_processor.js';

export const GEMINI_MODELS = [
  { id: 'gemma-3-27b-it', label: 'Gemma 3 27B Vision (Çok Yüksek Ücretsiz Kota — Önerilen)' },
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite (Çok Hızlı — 20/gün, 6\'lı Kolajla 120/gün)' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (En Yüksek Doğruluk — 20/gün, 6\'lı Kolajla 120/gün)' },
  { id: 'gemma-3-12b-it', label: 'Gemma 3 12B Vision (Hızlı & Yüksek Ücretsiz Kota)' },
  { id: 'gemini-flash-latest', label: 'Gemini Flash (En Güncel — AI Studio)' },
];

const VERTEX_CANDIDATE_MODELS = [
  { id: 'gemini-2.5-flash-lite', label: 'Vertex AI — Gemini 2.5 Flash-Lite (En Hızlı)' },
  { id: 'gemini-2.5-flash', label: 'Vertex AI — Gemini 2.5 Flash (Dengeli & Çok Doğru)' },
  { id: 'gemini-2.5-pro', label: 'Vertex AI — Gemini 2.5 Pro (Yavaş — Zor El Yazısı)' },
  { id: 'gemini-2.0-flash', label: 'Vertex AI — Gemini 2.0 Flash' },
];

const AI_STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google/models';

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
  if (s === 'gemini-2.5-flash-lite') return 1050;
  if (s === 'gemini-2.5-flash') return 1030;
  if (s === 'gemma-3-12b-it') return 980;
  if (s === 'gemini-flash-latest') return 960;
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

  // Görsel destekli Gemma 3 (27B / 12B / 4B) modellerine izin ver (1B sadece metindir!)
  const isGemmaVision = /^gemma-3-(27b|12b|4b)-it$/.test(id) || /^gemma-[4-9].*-it$/.test(id);
  const isGemini = id.startsWith('gemini-');
  if (!isGemini && !isGemmaVision) return false;

  const blocked = [
    'embedding', 'imagen', 'veo', 'tts', 'audio', 'speech',
    'aqa', 'bis', 'robotics', 'computer-use', 'deep-research', 'live',
  ];
  return !blocked.some((b) => id.includes(b));
}

/**
 * Gemma 3 gibi düz metin döndüren modellerin yanıtından JSON nesnesini veya dizisini güvenle ayıklar.
 */
export function extractJsonFromText(rawText) {
  const cleaned = String(rawText || '')
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    // Metin içinde ilk { ... } veya [ ... ] bloğunu ara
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

/**
 * 429 yanıtının "günlük kota bitti" (RPD) mi yoksa "dakikalık hız sınırı" (RPM) mı olduğunu tahmin eder.
 */
export function isDailyQuotaExhausted(bodyText) {
  const txt = String(bodyText || '').toLowerCase();
  return (
    txt.includes('perday') ||
    txt.includes('per_day') ||
    txt.includes('daily') ||
    txt.includes('requestsperday') ||
    txt.includes('generaterequestsperday')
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

function friendlyGeminiError(status, bodyText, modelId = '') {
  let apiMsg = '';
  try {
    const parsed = JSON.parse(bodyText);
    apiMsg = parsed?.error?.message || '';
  } catch {
    apiMsg = bodyText || '';
  }
  const detail = apiMsg ? ` (${apiMsg})` : '';
  if (status === 400 && /API key/i.test(apiMsg)) {
    return 'API anahtarı geçersiz görünüyor. Boşluk olmadan doğru kopyaladığınızdan emin olun.';
  }
  if (status === 401 || status === 403) {
    return `API anahtarı yetkisiz veya geçersiz${detail}`;
  }
  if (status === 404) {
    return `"${modelId || 'Seçili'}" modeli bu anahtarda bulunamadı${detail}`;
  }
  if (status === 429) {
    return `Kota sınırına ulaşıldı (${modelId}). Yüksek ücretsiz kotalı "Gemma 3 27B Vision" veya 6'lı Kolaj modunu kullanın${detail}`;
  }
  if (status >= 500) {
    return `Google sunucusu geçici olarak yoğun (${status}). Otomatik yedek denemeler de yanıt vermedi${detail}`;
  }
  return `Google API hatası (${status})${detail}`;
}

/**
 * Bir model 429 (günlük kota) veya 500/503 verdiğinde anında geçilebilecek yedek modelleri döndürür.
 * AI Studio'da yüksek kotalı Gemma 3 27B / 12B modelleri de otomatik yedek zincirine dahildir!
 */
export function getFailoverSiblingModels(primaryModel, provider = 'ai_studio', cachedModels = []) {
  const clean = normalizeModelId(primaryModel);
  const defaults = provider === 'vertex_express'
    ? ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash']
    : ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemma-3-27b-it', 'gemma-3-12b-it', 'gemini-flash-latest'];

  const liveGood = (Array.isArray(cachedModels) ? cachedModels : [])
    .map((m) => normalizeModelId(typeof m === 'string' ? m : m?.id))
    .filter((id) => id && (id.toLowerCase().includes('flash') || /^gemma-3-(27b|12b)-it$/i.test(id)));

  const seen = new Set([clean]);
  const out = [];
  for (const id of [...defaults, ...liveGood]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

async function postJsonSmart({ targetUrl, payload, signal, useLocalProxyFallback = false, timeoutMs = 24000 }) {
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
      headers: { 'Content-Type': 'application/json' },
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
    if (useLocalProxyFallback && typeof window !== 'undefined') {
      try {
        const proxyResp = await fetch('./api/vertex-proxy', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ url: targetUrl, payload }),
          signal,
        });
        const rawText = await proxyResp.text();
        return { ok: proxyResp.ok, status: proxyResp.status, rawText, viaProxy: true };
      } catch {
        // Proxy yok
      }
    }
    throw new Error('İnternet bağlantısı kurulamadı. Fotoğraf çevrimdışı kuyruğa alınabilir.');
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && timeoutCtrl) signal.removeEventListener('abort', onParentAbort);
  }
}

function adaptPayloadForModel(modelId, payload, plainTextMode = false) {
  const cleanId = normalizeModelId(modelId);
  const gemma = isGemmaModel(cleanId);
  const genCfg = { ...(payload.generationConfig || {}) };

  if (gemma || plainTextMode) {
    // Gemma 3 modelleri responseMimeType / responseSchema / thinkingConfig desteklemez!
    delete genCfg.responseMimeType;
    delete genCfg.responseSchema;
    delete genCfg.thinkingConfig;
  } else if (supportsZeroThinkingBudget(cleanId) && !genCfg.thinkingConfig) {
    genCfg.thinkingConfig = { thinkingBudget: 0 };
  }

  return {
    ...payload,
    generationConfig: genCfg,
  };
}

async function callGenerateContent({ apiKey, modelId, provider = 'ai_studio', payload, plainTextMode = false, signal }) {
  const cleanId = normalizeModelId(modelId);
  const base = provider === 'vertex_express' ? VERTEX_EXPRESS_BASE : AI_STUDIO_BASE;
  const targetUrl = `${base}/${encodeURIComponent(cleanId)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const reqPayload = adaptPayloadForModel(cleanId, payload, plainTextMode);
  let result = await postJsonSmart({
    targetUrl,
    payload: reqPayload,
    signal,
    useLocalProxyFallback: provider === 'vertex_express',
  });

  // Model thinkingConfig veya JSON mode'u 400 ile reddederse düz metin JSON moduyla anında tekrar dene
  if (result.status === 400 && /(thinking|json mode|response_mime_type|response_schema)/i.test(result.rawText || '')) {
    const safePayload = adaptPayloadForModel(cleanId, payload, true);
    result = await postJsonSmart({
      targetUrl,
      payload: safePayload,
      signal,
      useLocalProxyFallback: provider === 'vertex_express',
    });
  }

  return result;
}

export async function fetchAvailableGeminiModels(apiKey) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Önce API anahtarınızı girin.');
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
    throw new Error(friendlyGeminiError(resp.status, rawText, ''));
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

/**
 * Ortak akıllı yürütücü: 429 günlük kota veya 500/503 yoğunlukta otomatik olarak
 * kardeş Flash + yüksek kotalı Gemma 3 27B/12B modellerine geçiş yapar.
 */
async function executeWithSmartFailover({
  apiKey,
  model,
  apiProvider,
  cachedModels,
  payload,
  maxRateLimitRetries = 2,
  onRetryWait,
  onModelResolved,
  signal,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Gemini API anahtarı girilmemiş. Sağ üstteki Ayarlar simgesinden ekleyin.');
  }

  let activeProvider = apiProvider === 'vertex_express' || apiProvider === 'ai_studio'
    ? apiProvider
    : (cleanKey.startsWith('AQ.') ? 'vertex_express' : 'ai_studio');
  let activeModel = normalizeModelId(model);
  if (activeProvider === 'vertex_express' && (activeModel === 'gemini-flash-latest' || isGemmaModel(activeModel))) {
    activeModel = 'gemini-2.5-flash-lite';
  }

  const siblings = getFailoverSiblingModels(activeModel, activeProvider, cachedModels);
  const candidateModels = [activeModel, ...siblings].slice(0, 5);

  let lastRes = null;
  let lastErr = null;
  let rpmWaitsUsed = 0;

  for (let idx = 0; idx < candidateModels.length; idx++) {
    const tryModel = candidateModels[idx];
    if (idx > 0) {
      if (typeof onRetryWait === 'function') {
        onRetryWait(1, idx, candidateModels.length - 1, 'yedek_model', tryModel);
      }
      await sleepWithAbort(500, signal);
    }

    try {
      const res = await callGenerateContent({
        apiKey: cleanKey,
        modelId: tryModel,
        provider: activeProvider,
        payload,
        plainTextMode: isGemmaModel(tryModel),
        signal,
      });
      lastRes = res;
      lastErr = null;

      if (res.ok) {
        // Yedek modele başarılı geçiş olduysa (örn. günlük 20 kota bitince Gemma 3 27B'ye geçtiyse) bildir!
        if (tryModel !== activeModel && typeof onModelResolved === 'function') {
          onModelResolved(tryModel, null, activeProvider);
        }
        return { res, resolvedModel: tryModel };
      }

      // HTTP 429: Günlük kota (RPD) bittiyse beklemeden anında sonraki modele (ör. Gemma 3 27B'ye!) geç!
      if (res.status === 429) {
        if (isDailyQuotaExhausted(res.rawText)) {
          continue; // Anında sonraki yüksek kotalı modele atla!
        }
        // Dakikalık hız sınırı (RPM): başka model varsa ona geç, yoksa geri sayımla bekle
        if (idx + 1 < candidateModels.length) {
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
          idx--; // Aynı modeli tekrar dene
          continue;
        }
        continue;
      }

      // HTTP 500/502/503/504 veya 404: sonraki modele geç; 500 ise önce düz JSON dene
      if (res.status === 500 && !isGemmaModel(tryModel)) {
        const relaxedRes = await callGenerateContent({
          apiKey: cleanKey,
          modelId: tryModel,
          provider: activeProvider,
          payload,
          plainTextMode: true,
          signal,
        });
        if (relaxedRes.ok) {
          return { res: relaxedRes, resolvedModel: tryModel };
        }
        lastRes = relaxedRes;
      }
      if (res.status >= 500 || res.status === 404) {
        continue;
      }

      // 401/403 -> diğer provider'ı bir kez dene
      if ([400, 401, 403].includes(res.status)) {
        const altProvider = activeProvider === 'vertex_express' ? 'ai_studio' : 'vertex_express';
        const altModel = altProvider === 'vertex_express' ? 'gemini-2.5-flash-lite' : 'gemma-3-27b-it';
        const altRes = await callGenerateContent({
          apiKey: cleanKey,
          modelId: altModel,
          provider: altProvider,
          payload,
          plainTextMode: isGemmaModel(altModel),
          signal,
        });
        if (altRes.ok) {
          if (typeof onModelResolved === 'function') {
            onModelResolved(altModel, null, altProvider);
          }
          return { res: altRes, resolvedModel: altModel };
        }
        break;
      }
    } catch (err) {
      if (signal?.aborted) throw err;
      lastErr = err;
      if (idx + 1 < candidateModels.length) continue;
      throw err;
    }
  }

  if (lastRes && !lastRes.ok) {
    throw new Error(friendlyGeminiError(lastRes.status, lastRes.rawText, activeModel));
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
  const { mimeType, base64 } = extractBase64Payload(imageDataUrl);
  const prompt = buildExamReadPrompt(exam, rosterHintList, privacyNoNames);

  const payload = {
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
      maxOutputTokens: 380,
      responseMimeType: 'application/json',
      responseSchema: READ_RESPONSE_SCHEMA,
    },
  };

  const { res } = await executeWithSmartFailover({
    apiKey,
    model,
    apiProvider,
    cachedModels,
    payload,
    maxRateLimitRetries,
    onRetryWait,
    onModelResolved,
    signal,
  });

  const data = JSON.parse(res.rawText);
  const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!candidateText) {
    const finish = data?.candidates?.[0]?.finishReason || 'Bilinmiyor';
    throw new Error(`Model boş yanıt döndürdü (Neden: ${finish}). Fotoğrafı daha net çekip deneyin.`);
  }

  const parsed = extractJsonFromText(candidateText);
  return normalizeParsedSheet(parsed, privacyNoNames);
}

/**
 * 2-6 adet kağıdı tek kolaj görselinde TEK API isteğiyle okur (6x kota tasarrufu!).
 */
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
  const { mimeType, base64 } = extractBase64Payload(collageDataUrl);
  const prompt = buildCollageBatchPrompt(exam, sheetCount, rosterHintList, privacyNoNames);

  const payload = {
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
      maxOutputTokens: Math.max(900, sheetCount * 240),
      responseMimeType: 'application/json',
      responseSchema: COLLAGE_RESPONSE_SCHEMA,
    },
  };

  const { res } = await executeWithSmartFailover({
    apiKey,
    model,
    apiProvider,
    cachedModels,
    payload,
    maxRateLimitRetries: 2,
    onRetryWait,
    onModelResolved,
    signal,
  });

  const data = JSON.parse(res.rawText);
  const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!candidateText) {
    throw new Error('Toplu kolaj yanıtı boş döndü.');
  }

  const parsed = extractJsonFromText(candidateText);
  const arr = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.kagitlar) ? parsed.kagitlar : null);
  if (!arr || arr.length === 0) {
    throw new Error('Kolaj yanıtında kağıt dizisi bulunamadı.');
  }

  // sira (1..sheetCount) alanına göre hizala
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

  const testPayload = {
    contents: [{ role: 'user', parts: [{ text: 'Sadece OK yaz.' }] }],
    generationConfig: { maxOutputTokens: 12, temperature: 0 },
  };

  const t0 = performance.now();
  const requestedModel = normalizeModelId(model);

  const tryOrder = cleanKey.startsWith('AQ.')
    ? ['vertex_express', 'ai_studio']
    : ['ai_studio', 'vertex_express'];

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
    const reqClean = provider === 'vertex_express' && (requestedModel === 'gemini-flash-latest' || isGemmaModel(requestedModel))
      ? 'gemini-2.5-flash-lite'
      : requestedModel;
    if (modelsForProvider.some((m) => m.id === reqClean)) {
      candidates.push(reqClean);
    }
    for (const m of modelsForProvider.slice(0, 5)) {
      if (!candidates.includes(m.id)) candidates.push(m.id);
    }

    for (const candModel of candidates) {
      try {
        const res = await callGenerateContent({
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
        lastErrorMsg = friendlyGeminiError(res.status, res.rawText, candModel);
        if (res.status === 401 || res.status === 403) break;
      } catch (err) {
        lastErrorMsg = err.message;
        break;
      }
    }
  }

  return {
    ok: false,
    message: lastErrorMsg || 'Bağlantı başarısız. API anahtarınızı kontrol edin.',
    models: discoveredModels,
  };
}
