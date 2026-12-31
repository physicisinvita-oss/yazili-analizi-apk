/**
 * Birleşik Cihaz İçi Çevrimdışı OCR ve Yerel Dosya Dışa Aktarım Köprüsü.
 * Çalıştığı platformu otomatik algılar:
 * 1) Android Capacitor APK -> Google ML Kit On-Device (`ExamOcr` yerel eklentisi, %100 internetsiz)
 * 2) Mac Yerel Sunucu      -> macOS Apple Vision (`mac_server.py`, %100 internetsiz)
 * 3) Standart Web / PWA    -> Bulut Gemini Vision + Çevrimdışı Kuyruk
 */

function getAndroidExamOcrPlugin() {
  if (typeof window === 'undefined') return null;
  const cap = window.Capacitor;
  if (!cap) return null;
  if (cap.Plugins && cap.Plugins.ExamOcr) return cap.Plugins.ExamOcr;
  return null;
}

export function isAndroidNativeApp() {
  return Boolean(getAndroidExamOcrPlugin());
}

/**
 * Android APK içinde tarayıcı CORS engeline takılmadan izinli AI API'lere (NVIDIA NIM vb.) GET/POST atar.
 */
export async function nativeAndroidHttpPost({ url, method = 'POST', headers = {}, payload = null }) {
  const plugin = getAndroidExamOcrPlugin();
  if (!plugin || typeof plugin.httpPost !== 'function') return null;
  return plugin.httpPost({
    url,
    method,
    headers,
    body: method === 'GET' ? '' : JSON.stringify(payload ?? {}),
  });
}

/**
 * Cihaz içi çevrimdışı OCR durumunu kontrol eder (önce Android ML Kit, sonra Mac Apple Vision).
 */
export async function checkLocalOcrStatus() {
  const androidPlugin = getAndroidExamOcrPlugin();
  if (androidPlugin && typeof androidPlugin.getStatus === 'function') {
    try {
      const st = await androidPlugin.getStatus();
      if (st && st.available) {
        return {
          available: true,
          engine: 'android_mlkit',
          label: st.label || 'Android ML Kit (Çevrimdışı / API Anahtarsız)',
        };
      }
    } catch {
      // Devam et
    }
  }

  // Mac yerel sunucusu kontrolü
  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    return { available: false, engine: '', label: '' };
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 1500) : null;
  try {
    const resp = await fetch('./api/mac-vision/status', {
      method: 'GET',
      cache: 'no-store',
      signal: controller ? controller.signal : undefined,
    });
    if (timer) clearTimeout(timer);
    if (!resp.ok) return { available: false, engine: '', label: '' };
    const data = await resp.json();
    if (data?.available) {
      return {
        available: true,
        engine: 'mac_vision',
        label: data.label || 'Mac Apple Vision (Çevrimdışı / API Anahtarsız)',
      };
    }
    return { available: false, engine: '', label: '' };
  } catch {
    if (timer) clearTimeout(timer);
    return { available: false, engine: '', label: '' };
  }
}

function normalizeLocalOcrResponse(data) {
  return {
    studentNo: String(data?.studentNo || '').trim(),
    fullName: String(data?.fullName || '').trim(),
    section: String(data?.section || '').trim(),
    matchedNoHint: String(data?.matchedNoHint || '').trim(),
    rawScores: Array.isArray(data?.rawScores) ? data.rawScores : [],
    rawWrittenTotal:
      data?.rawWrittenTotal !== null &&
      data?.rawWrittenTotal !== undefined &&
      String(data.rawWrittenTotal).trim() !== ''
        ? String(data.rawWrittenTotal).trim()
        : null,
    hadCorrection: Boolean(data?.hadCorrection),
    aiConfidence: ['yuksek', 'orta', 'dusuk'].includes(data?.aiConfidence) ? data.aiConfidence : 'orta',
    notes: String(data?.notes || '').trim(),
  };
}

/**
 * Cihaz içi çevrimdışı OCR ile yazılı kağıdını okur (Android ML Kit veya Mac Apple Vision).
 */
export async function readExamSheetLocally({ imageDataUrl, exam, localEngine }) {
  const questionCount = Array.isArray(exam?.questions) ? exam.questions.length : 6;

  // 1) Android Capacitor Yerel ML Kit
  if (localEngine === 'android_mlkit' || isAndroidNativeApp()) {
    const plugin = getAndroidExamOcrPlugin();
    if (!plugin || typeof plugin.recognizeExamSheet !== 'function') {
      throw new Error('Android ML Kit eklentisi yüklenemedi.');
    }
    const res = await plugin.recognizeExamSheet({ imageDataUrl, questionCount });
    return normalizeLocalOcrResponse(res);
  }

  // 2) Mac Apple Vision yerel sunucusu
  let resp;
  try {
    resp = await fetch('./api/mac-vision/read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ imageDataUrl, questionCount }),
    });
  } catch {
    throw new Error('Mac Apple Vision yerel sunucusuna ulaşılamadı.');
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    throw new Error('Mac Apple Vision yanıtı çözümlenemedi.');
  }

  if (!resp.ok || data?.error) {
    throw new Error(data?.error || `Mac Apple Vision hatası (${resp.status})`);
  }

  return normalizeLocalOcrResponse(data);
}

/**
 * Android WebView'de .xlsx veya .json dosyalarını yerel Downloads klasörüne kaydedip paylaşım menüsünü açar.
 * Web tarayıcısında null döner (standart Blob indirme kullanılır).
 */
export async function saveFileNativeAndroid({ bytes, filename, mimeType, share = true }) {
  const plugin = getAndroidExamOcrPlugin();
  if (!plugin || typeof plugin.saveAndShareFile !== 'function') {
    return null;
  }

  // Uint8Array -> Base64 (büyük Excel dosyalarında call-stack taşmasını önlemek için parçalı)
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode.apply(null, slice);
  }
  const base64 = btoa(binary);

  return plugin.saveAndShareFile({ base64, filename, mimeType, share });
}
