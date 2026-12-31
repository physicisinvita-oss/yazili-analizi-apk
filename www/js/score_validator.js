/**
 * Puan Sağlama (Checksum) ve Otomatik Onay Karar Motoru.
 * Kurallar:
 * 1) Her soru puanı tam sayı ve [0, maxScore] aralığında olmalıdır.
 * 2) Öğretmen TOPLAM kutusunu doldurduysa: S1 + S2 + ... + Sn === TOPLAM kontrolü yapılır.
 * 3) Öğretmen TOPLAM kutusunu boş bıraktıysa: hata vermez, soru puanlarını otomatik toplar;
 *    ancak sağlama olmadığı için kullanıcıya hızlı 1-tık onay kartı gösterilir.
 * 4) Sadece TOPLAM dolu + sağlama tutuyor + sınırlar geçerli + öğrenci eşleşmesi kesin
 *    + tekrar tarama değil + AI güveni yüksek ise otomatik kaydedilip bip sesiyle geçilir.
 */

export function parseScoreInt(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return null;
    return Math.round(val);
  }
  const s = String(val).trim();
  if (!s || s === '-' || s === '—' || s === '/' || s.toLowerCase() === 'x' || s.toLowerCase() === 'bos' || s.toLowerCase() === 'boş') {
    return 0;
  }
  const cleaned = s.replace(/[^0-9-]/g, '');
  if (!cleaned || cleaned === '-') return null;
  const num = parseInt(cleaned, 10);
  return Number.isNaN(num) ? null : num;
}

/**
 * Gemini'den gelen ham puan dizisi ve öğrenci eşleşme sonucunu denetler.
 * @param {Object} params
 * @param {Array} params.questions - exam.questions ([{key, label, maxScore, outcome}])
 * @param {Array} params.rawScores - Okunan soru puanları dizisi
 * @param {number|string|null} params.rawWrittenTotal - Kağıtta yazan TOPLAM (boşsa null)
 * @param {Object} params.matchResult - matchStudentFromRoster çıktısı
 * @param {string} params.aiConfidence - 'yuksek' | 'orta' | 'dusuk'
 * @param {boolean} params.hadCorrection - Kağıtta üstü çizilip düzeltme var mı?
 * @param {boolean} params.autoSaveEnabled - Ayarlardan otomatik kaydetme açık mı?
 */
export function evaluateScanResult({
  questions,
  rawScores,
  rawWrittenTotal,
  matchResult,
  aiConfidence = 'yuksek',
  hadCorrection = false,
  autoSaveEnabled = true,
}) {
  const qList = Array.isArray(questions) ? questions : [];
  const scores = [];
  const warnings = [];
  const fieldErrors = []; // Hangi soru indekslerinde sorun var

  for (let i = 0; i < qList.length; i++) {
    const q = qList[i];
    const rawVal = Array.isArray(rawScores) ? rawScores[i] : null;
    const parsed = parseScoreInt(rawVal);

    if (parsed === null) {
      scores.push(0);
      fieldErrors.push(i);
      warnings.push(`${q.label} okunamadı (0 varsayıldı).`);
    } else if (parsed < 0) {
      scores.push(0);
      fieldErrors.push(i);
      warnings.push(`${q.label} negatif görünüyor (${parsed}).`);
    } else if (parsed > q.maxScore) {
      scores.push(parsed);
      fieldErrors.push(i);
      warnings.push(`${q.label} puanı (${parsed}), üst sınırı (${q.maxScore}) aşıyor!`);
    } else {
      scores.push(parsed);
    }
  }

  const computedSum = scores.reduce((acc, v) => acc + v, 0);
  const maxPossible = qList.reduce((acc, q) => acc + (Number(q.maxScore) || 0), 0);

  const hasWrittenTotal =
    rawWrittenTotal !== null &&
    rawWrittenTotal !== undefined &&
    String(rawWrittenTotal).trim() !== '';

  const writtenTotal = hasWrittenTotal ? parseScoreInt(rawWrittenTotal) : null;

  let checksumStatus = 'no_total'; // 'match' | 'mismatch' | 'no_total'
  if (hasWrittenTotal && writtenTotal !== null) {
    if (computedSum === writtenTotal) {
      checksumStatus = 'match';
    } else {
      checksumStatus = 'mismatch';
      warnings.push(
        `Toplam uyuşmazlığı: Soru toplamı ${computedSum}, kağıttaki TOPLAM ${writtenTotal} okundu!`
      );
    }
  } else if (hasWrittenTotal && writtenTotal === null) {
    checksumStatus = 'mismatch';
    warnings.push('Kağıttaki TOPLAM kutusu okunamadı.');
  } else {
    checksumStatus = 'no_total';
    // Kullanıcı tercihi: TOPLAM boşsa hata değil, kendisi toplar; ancak sağlama olmadığı için 1-tık onay gösterir.
  }

  if (computedSum > maxPossible) {
    warnings.push(`Hesaplanan toplam (${computedSum}) sınav tam puanını (${maxPossible}) aşıyor!`);
  }

  // Öğrenci eşleşme kontrolleri
  let studentOk = false;
  if (!matchResult || !matchResult.student) {
    warnings.push('Öğrenci Excel listesinde eşleştirilemedi. Lütfen listeden seçin.');
  } else if (matchResult.confidence === 'exact' || matchResult.confidence === 'high') {
    studentOk = true;
  } else {
    warnings.push(`Öğrenci eşleşmesi kesin değil (${matchResult.reason}).`);
  }

  if (matchResult?.isDuplicate) {
    warnings.push(
      `${matchResult.student.studentNo} ${matchResult.student.fullName} daha önce okutulmuş (mevcut not: ${matchResult.student.total}). Güncellemek için onaylayın.`
    );
  }

  if (hadCorrection) {
    warnings.push('Kağıtta üzeri çizilip düzeltilmiş rakam tespit edildi — hızlı kontrol önerilir.');
  }

  if (aiConfidence !== 'yuksek') {
    warnings.push(`Okuma güven seviyesi: ${aiConfidence.toUpperCase()} — lütfen kutuları kontrol edin.`);
  }

  // Karar: Otomatik kaydet mi, 1-tık hızlı onay mı, uyarı/düzeltme mi?
  const hasHardError =
    checksumStatus === 'mismatch' ||
    fieldErrors.length > 0 ||
    computedSum > maxPossible ||
    !studentOk ||
    Boolean(matchResult?.isDuplicate);

  let decision = 'review'; // 'auto_save' | 'quick_confirm' | 'review'
  if (
    autoSaveEnabled &&
    !hasHardError &&
    checksumStatus === 'match' &&
    aiConfidence === 'yuksek' &&
    !hadCorrection
  ) {
    decision = 'auto_save';
  } else if (
    !hasHardError &&
    checksumStatus === 'no_total' &&
    aiConfidence === 'yuksek' &&
    !hadCorrection
  ) {
    // TOPLAM boş bırakılmış ama her şey temiz -> hızlı 1-tık onay kartı
    decision = 'quick_confirm';
  } else {
    decision = 'review';
  }

  return {
    scores,
    computedSum,
    writtenTotal,
    maxPossible,
    checksumStatus,
    fieldErrors,
    warnings,
    decision,
    studentOk,
  };
}
