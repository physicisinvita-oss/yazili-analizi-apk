/**
 * Mac Yerel Apple Vision OCR İstemcisi.
 * Uygulama Mac üzerinde `baslat_yerel.command` (mac_server.py) ile açıldığında
 * hiçbir API anahtarı veya internet bağlantısı gerekmeden macOS Apple Vision ile okur.
 */

export async function checkMacVisionStatus() {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') {
    return { available: false, label: '' };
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
    if (!resp.ok) return { available: false, label: '' };
    const data = await resp.json();
    return {
      available: Boolean(data?.available),
      label: data?.label || 'Mac Apple Vision (API Anahtarsız)',
    };
  } catch {
    if (timer) clearTimeout(timer);
    return { available: false, label: '' };
  }
}

export async function readExamSheetWithMacVision({ imageDataUrl, exam }) {
  const questionCount = Array.isArray(exam?.questions) ? exam.questions.length : 6;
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

  return {
    studentNo: String(data.studentNo || '').trim(),
    fullName: String(data.fullName || '').trim(),
    section: String(data.section || '').trim(),
    matchedNoHint: String(data.matchedNoHint || '').trim(),
    rawScores: Array.isArray(data.rawScores) ? data.rawScores : [],
    rawWrittenTotal:
      data.rawWrittenTotal !== null && data.rawWrittenTotal !== undefined && String(data.rawWrittenTotal).trim() !== ''
        ? String(data.rawWrittenTotal).trim()
        : null,
    hadCorrection: Boolean(data.hadCorrection),
    aiConfidence: ['yuksek', 'orta', 'dusuk'].includes(data.aiConfidence) ? data.aiConfidence : 'orta',
    notes: String(data.notes || '').trim(),
  };
}
