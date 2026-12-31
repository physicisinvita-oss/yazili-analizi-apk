/**
 * Gemini Vision API & Vertex AI Express Mode (`AQ.`) — Çift Uç Noktalı Okuyucu.
 * - Google AI Studio (`generativelanguage.googleapis.com`, AIza...) ve Vertex AI Express (`AQ.`) desteği.
 * - Ücretsiz katman dakikalık hız sınırında (HTTP 429) otomatik geri sayımlı bekleme ve yeniden deneme.
 * - İsteğe bağlı KVKK Gizlilik Modu (yalnızca Öğrenci No + puanlar okunur, ad-soyad gönderilmez).
 * - Seçili model 404 verirse aktif çalışan modele otomatik geçiş yapar.
 */

import { extractBase64Payload } from './image_processor.js';

export const GEMINI_MODELS = [
  { id: 'gemini-2.5-flash-lite', label: 'Gemini 2.5 Flash-Lite (En Hızlı — ~0,8 sn & Yüksek Kota)' },
  { id: 'gemini-2.5-flash', label: 'Gemini 2.5 Flash (Dengeli — Hızlı & Çok Doğru)' },
  { id: 'gemini-flash-latest', label: 'Gemini Flash (En Güncel — AI Studio)' },
  { id: 'gemini-2.5-pro', label: 'Gemini 2.5 Pro (Yavaş — Sadece Çok Zor El Yazısı)' },
];

const VERTEX_CANDIDATE_MODELS = [
  { id: 'gemini-2.5-flash-lite', label: 'Vertex AI — Gemini 2.5 Flash-Lite (En Hızlı)' },
  { id: 'gemini-2.5-flash', label: 'Vertex AI — Gemini 2.5 Flash (Dengeli & Çok Doğru)' },
  { id: 'gemini-2.5-pro', label: 'Vertex AI — Gemini 2.5 Pro (Yavaş — Zor El Yazısı)' },
  { id: 'gemini-2.0-flash', label: 'Vertex AI — Gemini 2.0 Flash' },
];

function supportsZeroThinkingBudget(modelId) {
  const s = String(modelId || '').toLowerCase();
  // Gemini 2.5+ Flash / Flash-Lite modellerinde thinkingBudget:0 desteklenir (Pro ve 2.0'da gönderilmez)
  if (s.includes('pro') || s.includes('2.0')) return false;
  return s.includes('2.5-flash') || s.includes('flash-latest') || /gemini-[3-9].*flash/.test(s);
}

const AI_STUDIO_BASE = 'https://generativelanguage.googleapis.com/v1beta/models';
const VERTEX_EXPRESS_BASE = 'https://aiplatform.googleapis.com/v1/publishers/google/models';

export function normalizeModelId(model) {
  return String(model || '').trim().replace(/^models\//i, '') || 'gemini-2.5-flash';
}

function scoreModelForExamOcr(id) {
  const s = id.toLowerCase();
  if (s === 'gemini-flash-latest') return 1000;
  const vm = s.match(/gemini-(\d+(?:\.\d+)?)/);
  const ver = vm ? parseFloat(vm[1]) : 1.0;
  let score = ver * 100;
  if (s.includes('flash') && !s.includes('lite')) score += 60;
  else if (s.includes('flash-lite')) score += 45;
  else if (s.includes('pro')) score += 35;
  if (!s.includes('preview') && !s.includes('exp') && !s.includes('thinking')) score += 20;
  return score;
}

function isSuitableVisionModel(modelObj) {
  const methods = Array.isArray(modelObj?.supportedGenerationMethods)
    ? modelObj.supportedGenerationMethods
    : [];
  if (!methods.includes('generateContent')) return false;
  const id = normalizeModelId(modelObj?.name || '').toLowerCase();
  if (!id.startsWith('gemini-')) return false;
  const blocked = [
    'embedding', 'imagen', 'veo', 'tts', 'audio', 'speech',
    'aqa', 'bis', 'robotics', 'computer-use', 'deep-research', 'live',
  ];
  return !blocked.some((b) => id.includes(b));
}

/**
 * HTTP 429 yanıt gövdesinden Google'ın önerdiği bekleme süresini (saniye) çıkarır.
 */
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
    // Varsayılan bekleme süresi
  }
  return fallback;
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
    return `Ücretsiz kota/hız sınırına ulaşıldı. Biraz bekleyip tekrar deneyin veya Flash-Lite modelini seçin${detail}`;
  }
  if (status >= 500) {
    return `Google sunucusu geçici olarak yoğun (${status}). Otomatik denemeler de yanıt vermedi; kağıt kuyruğa alındı${detail}`;
  }
  return `Google API hatası (${status})${detail}`;
}

/**
 * Bir model 500/503/zaman aşımı verdiğinde anında geçilebilecek kardeş hızlı Flash modellerini döndürür.
 * Anahtardan çekilmiş canlı model listesi (cachedModels) varsa onları da havuza ekler.
 */
export function getFailoverSiblingModels(primaryModel, provider = 'ai_studio', cachedModels = []) {
  const clean = normalizeModelId(primaryModel);
  const defaults = provider === 'vertex_express'
    ? ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-2.0-flash']
    : ['gemini-2.5-flash-lite', 'gemini-2.5-flash', 'gemini-flash-latest'];

  const liveFlash = (Array.isArray(cachedModels) ? cachedModels : [])
    .map((m) => normalizeModelId(typeof m === 'string' ? m : m?.id))
    .filter((id) => id && id.toLowerCase().includes('flash'));

  const seen = new Set([clean]);
  const out = [];
  for (const id of [...defaults, ...liveFlash]) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

async function postJsonSmart({ targetUrl, payload, signal, useLocalProxyFallback = false, timeoutMs = 20000 }) {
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
      throw new Error('Google sunucusu 20 saniyede yanıt vermedi (zaman aşımı). Tekrar deneyin veya Flash-Lite seçin.');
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
        // Proxy yoksa aşağıdaki genel ağ hatasını fırlat
      }
    }
    throw new Error('İnternet bağlantısı kurulamadı. Fotoğraf çevrimdışı kuyruğa alınabilir.');
  } finally {
    if (timer) clearTimeout(timer);
    if (signal && timeoutCtrl) signal.removeEventListener('abort', onParentAbort);
  }
}

async function callGenerateContent({ apiKey, modelId, provider = 'ai_studio', payload, signal }) {
  const cleanId = normalizeModelId(modelId);
  const base = provider === 'vertex_express' ? VERTEX_EXPRESS_BASE : AI_STUDIO_BASE;
  const targetUrl = `${base}/${encodeURIComponent(cleanId)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  // Flash modellerinde iç düşünmeyi kapat (thinkingBudget: 0) -> 5-8 kat daha hızlı yanıt!
  let reqPayload = payload;
  const addedThinkingOff =
    supportsZeroThinkingBudget(cleanId) &&
    payload?.generationConfig &&
    !payload.generationConfig.thinkingConfig;
  if (addedThinkingOff) {
    reqPayload = {
      ...payload,
      generationConfig: {
        ...payload.generationConfig,
        thinkingConfig: { thinkingBudget: 0 },
      },
    };
  }

  let result = await postJsonSmart({
    targetUrl,
    payload: reqPayload,
    signal,
    useLocalProxyFallback: provider === 'vertex_express',
  });

  // Eğer bir model sürümü thinkingConfig parametresini reddederse (HTTP 400), parametresiz anında tekrar dene
  if (addedThinkingOff && result.status === 400 && /thinking/i.test(result.rawText || '')) {
    result = await postJsonSmart({
      targetUrl,
      payload,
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
      const disp = m.displayName ? `${m.displayName} (${id})` : id;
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

function buildExamReadPrompt(exam, rosterHintList = [], privacyNoNames = false) {
  const questions = exam.questions || [];
  const qDesc = questions.map((q) => `${q.label} (max ${q.maxScore})`).join(', ');
  const totalMax = questions.reduce((a, q) => a + (Number(q.maxScore) || 0), 0);

  let rosterBlock = '';
  if (rosterHintList.length > 0) {
    if (privacyNoNames) {
      // KVKK gizlilik modu: yalnızca okul numaraları verilir, öğrenci ad-soyadı gönderilmez!
      const nums = rosterHintList.slice(0, 160).map((s) => s.studentNo).filter(Boolean).join(', ');
      if (nums) {
        rosterBlock = `\n\nGEÇERLİ ÖĞRENCİ NUMARALARI (Sadece numara eşleştirmesi için): ${nums}`;
      }
    } else {
      const compact = rosterHintList
        .slice(0, 120)
        .map((s) => `${s.studentNo}: ${s.fullName}${s.section ? ` (${s.section})` : ''}`)
        .join('\n');
      rosterBlock = `\n\nREFERANS SINIF LİSTESİ (Öğrenci el yazısını doğru eşleştirmek için kullan):\n${compact}`;
    }
  }

  const nameRule = privacyNoNames
    ? '7. GİZLİLİK MODU AKTİF: "adi_soyadi" alanını boş ("") bırak; YALNIZCA "ogrenci_no" ve "sinif_sube" alanlarını oku ve eşleşen okul numarasını "eslesen_no" alanına yaz.'
    : '7. Öğrencinin el yazısı "ogrenci_no", "adi_soyadi", "sinif_sube" alanlarını oku. Referans sınıf listesi verildiyse eşleşen öğrencinin okul numarasını "eslesen_no" alanına yaz (emin değilsen boş bırak).';

  return `Sen bir Türk lise/ortaokul yazılı sınav kağıdı puan okuma uzmanısın.
Fotoğrafta yazılı kağıdının üst kısmındaki öğrenci bilgileri (Adı ve Soyadı, Sınıfı/Şubesi, Öğrenci Numarası) ve "ÖĞRETMEN PUAN ÇİZELGESİ" tablosu bulunuyor.

BEKLENEN TABLO YAPISI:
- Tam olarak ${questions.length} soru sütunu var: ${qDesc}
- En sağda "TOPLAM" kutusu var (sınav tam puanı: ${totalMax}).

KESİN OKUMA KURALLARI:
1. "soru_puanlari" dizisi TAM OLARAK ${questions.length} elemanlı olmalıdır (soldan sağa S1'den S${questions.length}'e kadar).
2. Her soru kutusundaki öğretmenin el yazısı tam sayı puanını metin olarak yaz (ör. "15", "8", "0").
3. Bir soru kutusu tamamen boşsa veya tire (-), çizgi (/), çarpı (X) varsa "0" yaz. Rakam gerçekten okunamıyorsa "?" yaz.
4. Öğretmen bir rakamın üzerini çizip yanına/üstüne yeni puan yazdıysa YALNIZCA son geçerli düzeltilmiş puanı oku ve "duzeltme_var": true yap.
5. "TOPLAM" kutusu öğretmence elle doldurulmuşsa "toplam_yazili_mi": true yap ve kutuda YAZAN sayıyı aynen "toplam_metin" alanına yaz (kendin toplama yapma, kağıtta ne yazıyorsa onu oku ki sistem toplama hatasını yakalayabilsin!).
6. "TOPLAM" kutusu tamamen BOŞ bırakılmışsa "toplam_yazili_mi": false ve "toplam_metin": "" yap.
${nameRule}
8. Tüm kutular net ve tereddütsüz okunduysa "guven": "yuksek"; bir-iki rakam hafif belirsizse "orta"; bulanık/kesik/çok karışıksa "dusuk" ver.${rosterBlock}`;
}

const READ_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    ogrenci_no: { type: 'STRING', description: 'Kağıtta yazılı öğrenci numarası (sadece rakamlar, yoksa boş)' },
    adi_soyadi: { type: 'STRING', description: 'Kağıtta yazılı öğrencinin adı ve soyadı (gizlilik modunda boş)' },
    sinif_sube: { type: 'STRING', description: 'Kağıtta yazılı sınıf/şube (ör. 9-A)' },
    eslesen_no: { type: 'STRING', description: 'Referans listeden eşleşen öğrenci numarası (emin değilse boş)' },
    soru_puanlari: {
      type: 'ARRAY',
      items: { type: 'STRING' },
      description: 'Soldan sağa her soru kutusunun puanı (ör. ["15","12","10","18","12","15"])',
    },
    toplam_yazili_mi: { type: 'BOOLEAN', description: 'TOPLAM kutusu öğretmen tarafından doldurulmuş mu?' },
    toplam_metin: { type: 'STRING', description: 'TOPLAM kutusunda yazan sayı (boşsa "")' },
    duzeltme_var: { type: 'BOOLEAN', description: 'Herhangi bir kutuda üzeri çizilip düzeltilen rakam var mı?' },
    guven: { type: 'STRING', enum: ['yuksek', 'orta', 'dusuk'], description: 'Genel okuma güveni' },
    notlar: { type: 'STRING', description: 'Varsa belirsizlik veya düzeltme hakkında kısa Türkçe not' },
  },
  required: [
    'ogrenci_no',
    'adi_soyadi',
    'sinif_sube',
    'eslesen_no',
    'soru_puanlari',
    'toplam_yazili_mi',
    'toplam_metin',
    'duzeltme_var',
    'guven',
    'notlar',
  ],
};

export async function readExamSheetWithGemini({
  apiKey,
  model = 'gemini-2.5-flash',
  apiProvider = 'auto',
  cachedModels = [],
  imageDataUrl,
  exam,
  rosterHintList = [],
  privacyNoNames = false,
  maxRateLimitRetries = 3,
  onRetryWait,
  signal,
  onModelResolved,
}) {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    throw new Error('Gemini API anahtarı girilmemiş. Sağ üstteki Ayarlar simgesinden ekleyin.');
  }

  let activeProvider = apiProvider === 'vertex_express' || apiProvider === 'ai_studio'
    ? apiProvider
    : (cleanKey.startsWith('AQ.') ? 'vertex_express' : 'ai_studio');
  let activeModel = normalizeModelId(model);
  if (activeProvider === 'vertex_express' && activeModel === 'gemini-flash-latest') {
    activeModel = 'gemini-2.5-flash';
  }

  const { mimeType, base64 } = extractBase64Payload(imageDataUrl);
  const prompt = buildExamReadPrompt(exam, rosterHintList, privacyNoNames);

  const strictPayload = {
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
      maxOutputTokens: 320,
      responseMimeType: 'application/json',
      responseSchema: READ_RESPONSE_SCHEMA,
    },
  };

  // HTTP 500 şema-çözücü hatalarında kullanılacak sadeleştirilmiş JSON yedek isteği
  const simpleJsonPrompt = `${prompt}\n\nYALNIZCA geçerli bir JSON nesnesi döndür. Zorunlu anahtarlar: {"ogrenci_no":"","adi_soyadi":"","sinif_sube":"","eslesen_no":"","soru_puanlari":[],"toplam_yazili_mi":true,"toplam_metin":"","duzeltme_var":false,"guven":"yuksek","notlar":""}`;
  const relaxedPayload = {
    contents: [
      {
        role: 'user',
        parts: [
          { text: simpleJsonPrompt },
          { inlineData: { mimeType, data: base64 } },
        ],
      },
    ],
    generationConfig: {
      temperature: 0,
      maxOutputTokens: 320,
      responseMimeType: 'application/json',
    },
  };

  const siblingModels = getFailoverSiblingModels(activeModel, activeProvider, cachedModels);
  let res = null;
  let lastTransientError = null;

  // Plan:
  // 0) Birincil model (strict schema)
  // 1) 500/503/timeout olursa: 0.7 sn sonra kardeş Flash modele anında geç (strict schema)
  // 2) Hâlâ 500/503/timeout olursa: 1.5 sn sonra birincil modelde sadeleştirilmiş JSON (responseSchema olmadan)
  // 3) Hâlâ 500/503/timeout olursa: 2.5 sn sonra 2. kardeş modelde sadeleştirilmiş JSON
  const attemptPlan = [
    { modelId: activeModel, payload: strictPayload, waitMs: 0 },
    { modelId: siblingModels[0] || activeModel, payload: strictPayload, waitMs: 700 },
    { modelId: activeModel, payload: relaxedPayload, waitMs: 1500 },
    { modelId: siblingModels[1] || siblingModels[0] || activeModel, payload: relaxedPayload, waitMs: 2500 },
  ];

  let rateLimitRetriesUsed = 0;

  for (let step = 0; step < attemptPlan.length; step++) {
    const plan = attemptPlan[step];
    if (plan.waitMs > 0) {
      if (typeof onRetryWait === 'function') {
        onRetryWait(Math.ceil(plan.waitMs / 1000), step, attemptPlan.length - 1, 'sunucu');
      }
      await sleepWithAbort(plan.waitMs, signal);
    }

    try {
      res = await callGenerateContent({
        apiKey: cleanKey,
        modelId: plan.modelId,
        provider: activeProvider,
        payload: plan.payload,
        signal,
      });
      lastTransientError = null;
    } catch (err) {
      // Kullanıcı durdurduysa hemen çık
      if (signal?.aborted) throw err;
      lastTransientError = err;
      // Zaman aşımı veya geçici ağ takılmasında bir sonraki yedek adıma geç
      if (step + 1 < attemptPlan.length) continue;
      throw err;
    }

    if (res.ok) {
      activeModel = plan.modelId;
      break;
    }

    // HTTP 429 (Dakikalık hız sınırı): önce kardeş modele şans ver, yine 429 ise geri sayımla bekle
    if (res.status === 429 && rateLimitRetriesUsed < maxRateLimitRetries) {
      rateLimitRetriesUsed++;
      const waitSec = parseRetryDelaySeconds(res.rawText, rateLimitRetriesUsed - 1);
      for (let rem = waitSec; rem > 0; rem--) {
        if (typeof onRetryWait === 'function') {
          onRetryWait(rem, rateLimitRetriesUsed, maxRateLimitRetries, 'kota');
        }
        await sleepWithAbort(1000, signal);
      }
      step--; // Aynı adımı tekrar dene
      continue;
    }

    // HTTP 500 / 502 / 503 / 504: bir sonraki yedek modele / sadeleştirilmiş şemaya sessizce geç!
    if (res.status >= 500 && step + 1 < attemptPlan.length) {
      continue;
    }

    // 400/401/403/404 gibi kalıcı istemci hatalarında 5xx döngüsünden çıkıp aşağıdaki kurtarmaya geç
    break;
  }

  if (!res && lastTransientError) throw lastTransientError;

  const payload = strictPayload;

  // İlk uç nokta 400/401/403/404 verirse diğer uç noktayı (AI Studio <-> Vertex Express) otomatik dene
  if (!res.ok && [400, 401, 403, 404].includes(res.status)) {
    const altProvider = activeProvider === 'vertex_express' ? 'ai_studio' : 'vertex_express';
    const altModel = altProvider === 'vertex_express' && activeModel === 'gemini-flash-latest'
      ? 'gemini-2.5-flash'
      : activeModel;
    try {
      const altRes = await callGenerateContent({
        apiKey: cleanKey,
        modelId: altModel,
        provider: altProvider,
        payload,
        signal,
      });
      if (altRes.ok) {
        res = altRes;
        activeProvider = altProvider;
        activeModel = altModel;
        if (typeof onModelResolved === 'function') {
          onModelResolved(activeModel, null, activeProvider);
        }
      }
    } catch {
      // İlk hatayla devam
    }
  }

  // Hâlâ 404 ise canlı listeden çalışan modele geç
  if (!res.ok && res.status === 404) {
    try {
      const fetched = await fetchAvailableGeminiModels(cleanKey);
      const fallback = (fetched.models || []).find((m) => m.id !== activeModel);
      if (fallback) {
        const retry = await callGenerateContent({
          apiKey: cleanKey,
          modelId: fallback.id,
          provider: fetched.provider,
          payload,
          signal,
        });
        if (retry.ok) {
          res = retry;
          activeProvider = fetched.provider;
          activeModel = fallback.id;
          if (typeof onModelResolved === 'function') {
            onModelResolved(activeModel, fetched.models, activeProvider);
          }
        }
      }
    } catch {
      // İlk hatayla devam
    }
  }

  if (!res.ok) {
    throw new Error(friendlyGeminiError(res.status, res.rawText, activeModel));
  }

  let data;
  try {
    data = JSON.parse(res.rawText);
  } catch {
    throw new Error('Gemini yanıtı çözümlenemedi.');
  }

  const candidateText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!candidateText) {
    const finish = data?.candidates?.[0]?.finishReason || 'Bilinmiyor';
    throw new Error(`Gemini boş yanıt döndürdü (Neden: ${finish}). Fotoğrafı daha net çekip deneyin.`);
  }

  let parsed;
  try {
    parsed = JSON.parse(candidateText);
  } catch {
    const stripped = candidateText.replace(/^```json\s*/i, '').replace(/```\s*$/, '').trim();
    parsed = JSON.parse(stripped);
  }

  return {
    studentNo: String(parsed.ogrenci_no || '').trim(),
    fullName: privacyNoNames ? '' : String(parsed.adi_soyadi || '').trim(),
    section: String(parsed.sinif_sube || '').trim(),
    matchedNoHint: String(parsed.eslesen_no || '').trim(),
    rawScores: Array.isArray(parsed.soru_puanlari) ? parsed.soru_puanlari : [],
    rawWrittenTotal: parsed.toplam_yazili_mi ? String(parsed.toplam_metin || '').trim() : null,
    hadCorrection: Boolean(parsed.duzeltme_var),
    aiConfidence: ['yuksek', 'orta', 'dusuk'].includes(parsed.guven) ? parsed.guven : 'orta',
    notes: String(parsed.notlar || '').trim(),
  };
}

export async function testGeminiConnection(apiKey, model = 'gemini-2.5-flash') {
  const cleanKey = String(apiKey || '').trim();
  if (!cleanKey) {
    return { ok: false, message: 'Lütfen önce API anahtarınızı yapıştırın.', models: [] };
  }

  const testPayload = {
    contents: [{ role: 'user', parts: [{ text: 'Sadece OK yaz.' }] }],
    generationConfig: { maxOutputTokens: 8, temperature: 0 },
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
    const reqClean = provider === 'vertex_express' && requestedModel === 'gemini-flash-latest'
      ? 'gemini-2.5-flash'
      : requestedModel;
    if (modelsForProvider.some((m) => m.id === reqClean)) {
      candidates.push(reqClean);
    }
    for (const m of modelsForProvider.slice(0, 4)) {
      if (!candidates.includes(m.id)) candidates.push(m.id);
    }

    for (const candModel of candidates) {
      try {
        const res = await callGenerateContent({
          apiKey: cleanKey,
          modelId: candModel,
          provider,
          payload: testPayload,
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
