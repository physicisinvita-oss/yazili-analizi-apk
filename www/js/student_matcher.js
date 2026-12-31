/**
 * Türkçe Duyarlı Akıllı Öğrenci Eşleştirici.
 * Kağıttan okunan Öğrenci Numarası, Ad-Soyad ve Şube bilgisini
 * yüklenen Excel öğrenci listesiyle karşılaştırır; en güçlü eşleşmeyi ve adayları döndürür.
 */

export function normalizeTurkish(str) {
  return String(str || '')
    // OCR kaynaklı Kiril benzer harfleri Latin'e çevir (ör. 9-А -> 9-A)
    .replace(/[\u0410\u0430]/g, 'a')
    .replace(/[\u0412\u0432]/g, 'b')
    .replace(/[\u0421\u0441]/g, 'c')
    .replace(/[\u0415\u0435]/g, 'e')
    .replace(/[\u041d\u043d]/g, 'h')
    .replace(/[\u041a\u043a]/g, 'k')
    .replace(/[\u041c\u043c]/g, 'm')
    .replace(/[\u041e\u043e]/g, 'o')
    .replace(/[\u0420\u0440]/g, 'p')
    .replace(/[\u0422\u0442]/g, 't')
    .replace(/[\u0425\u0445]/g, 'x')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeDigits(str) {
  return String(str || '')
    .replace(/[Oo]/g, '0')
    .replace(/[Il|]/g, '1')
    .replace(/[^0-9]/g, '');
}

export function normalizeSection(str) {
  return normalizeTurkish(str).replace(/\s+/g, '').replace(/-/g, '');
}

/**
 * Standart Levenshtein uzaklığı (kısa ad-soyad ve okul no karşılaştırması için).
 */
export function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;

  const prev = new Array(b.length + 1);
  const curr = new Array(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
  }
  return prev[b.length];
}

export function stringSimilarity(a, b) {
  const na = normalizeTurkish(a);
  const nb = normalizeTurkish(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const maxLen = Math.max(na.length, nb.length);
  return Math.max(0, 1 - levenshtein(na, nb) / maxLen);
}

/**
 * Token tabanlı ad-soyad benzerliği (ör. "Ahmet Mehmet Yılmaz" <-> "Ahmet Yılmaz" veya "Yılmaz Ahmet").
 */
export function nameSimilarity(rawName, rosterName) {
  const a = normalizeTurkish(rawName);
  const b = normalizeTurkish(rosterName);
  if (!a || !b) return 0;
  if (a === b) return 1;

  const direct = stringSimilarity(a, b);
  const tokensA = a.split(' ').filter(Boolean);
  const tokensB = b.split(' ').filter(Boolean);
  if (tokensA.length === 0 || tokensB.length === 0) return direct;

  let sumA = 0;
  for (const ta of tokensA) {
    let best = 0;
    for (const tb of tokensB) {
      best = Math.max(best, stringSimilarity(ta, tb));
    }
    sumA += best;
  }
  const avgA = sumA / tokensA.length;

  let sumB = 0;
  for (const tb of tokensB) {
    let best = 0;
    for (const ta of tokensA) {
      best = Math.max(best, stringSimilarity(tb, ta));
    }
    sumB += best;
  }
  const avgB = sumB / tokensB.length;

  // Sıra farklılığını tolere eden karma skor
  const tokenScore = (avgA * 0.55) + (avgB * 0.45);
  return Math.max(direct, tokenScore);
}

/**
 * Okunan öğrenci bilgilerini Excel listesiyle eşleştirir.
 * @param {Object} readInfo - { studentNo, fullName, section, matchedNoHint }
 * @param {Array} students - Sınavın öğrenci listesi
 * @param {string} activeSection - Aktif şube filtresi ('ALL' veya '9-A' vb.)
 * @returns {{
 *   student: Object|null,
 *   confidence: 'exact'|'high'|'medium'|'none',
 *   score: number,
 *   isDuplicate: boolean,
 *   reason: string,
 *   candidates: Array<{student: Object, score: number, reason: string}>
 * }}
 */
export function matchStudentFromRoster(readInfo, students, activeSection = 'ALL') {
  if (!Array.isArray(students) || students.length === 0) {
    return {
      student: null,
      confidence: 'none',
      score: 0,
      isDuplicate: false,
      reason: 'Yüklü öğrenci listesi yok.',
      candidates: [],
    };
  }

  const rawNo = normalizeDigits(readInfo?.studentNo || '');
  const hintNo = normalizeDigits(readInfo?.matchedNoHint || '');
  const rawName = String(readInfo?.fullName || '').trim();
  const rawSec = normalizeSection(readInfo?.section || '');
  const activeSecNorm = activeSection && activeSection !== 'ALL' ? normalizeSection(activeSection) : '';

  const scored = students.map((st) => {
    const stNo = normalizeDigits(st.studentNo);
    const stSec = normalizeSection(st.section);
    let score = 0;
    const reasons = [];

    // 1. Numara eşleşmesi
    let noExact = false;
    let noNear = false;
    if (rawNo && stNo) {
      if (rawNo === stNo) {
        score += 0.68;
        noExact = true;
        reasons.push('Numara tam eşleşti');
      } else if (hintNo && hintNo === stNo) {
        score += 0.45;
        reasons.push('AI numara önerisi');
      } else if (stNo.length >= 2 && levenshtein(rawNo, stNo) === 1) {
        score += 0.34;
        noNear = true;
        reasons.push('Numara 1 rakam yakın');
      }
    } else if (hintNo && stNo && hintNo === stNo) {
      score += 0.42;
      reasons.push('AI numara önerisi');
    }

    // 2. Ad-Soyad eşleşmesi (kurşun kalem el yazısında 1–2 harf sapmasına toleranslı)
    const nSim = rawName ? nameSimilarity(rawName, st.fullName) : 0;
    if (nSim >= 0.92) {
      score += 0.52;
      reasons.push('Ad-soyad tam');
    } else if (nSim >= 0.78) {
      score += 0.44;
      reasons.push('Ad-soyad çok yakın');
    } else if (nSim >= 0.65) {
      score += 0.30;
      reasons.push('Ad-soyad yakın');
    } else if (nSim >= 0.52) {
      score += 0.20;
      reasons.push('Ad-soyad kısmen yakın');
    }

    // 3. Şube uyumu
    if (activeSecNorm && stSec === activeSecNorm) {
      score += 0.08;
    } else if (rawSec && stSec && rawSec === stSec) {
      score += 0.08;
      reasons.push('Şube eşleşti');
    } else if (activeSecNorm && stSec && stSec !== activeSecNorm) {
      score -= 0.08;
    }

    // 4. Henüz okunmamış öğrencilere ufak eşitlik bozma önceliği
    if (st.status === 'pending') {
      score += 0.02;
    }

    return {
      student: st,
      score: Math.min(1, Math.max(0, Number(score.toFixed(3)))),
      noExact,
      noNear,
      nSim,
      reason: reasons.join(', ') || 'Zayıf eşleşme',
    };
  });

  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const second = scored[1];
  const margin = second ? top.score - second.score : top.score;

  // Güven seviyesi belirleme
  let confidence = 'none';
  let matchedStudent = null;

  if (top && top.noExact && (!rawName || top.nSim >= 0.55) && margin >= 0.12) {
    confidence = 'exact';
    matchedStudent = top.student;
  } else if (top && top.noExact && top.nSim < 0.55 && rawName.length >= 4) {
    // Numara tutuyor ama ad-soyad bambaşka! Öğrenci yanlış numara yazmış olabilir -> kontrol iste!
    confidence = 'medium';
    matchedStudent = top.student;
    top.reason = 'Numara tuttu ama ad-soyad farklı görünüyor';
  } else if (top && top.score >= 0.78 && margin >= 0.15) {
    confidence = 'high';
    matchedStudent = top.student;
  } else if (top && top.nSim >= 0.88 && !rawNo && margin >= 0.16) {
    confidence = 'high';
    matchedStudent = top.student;
  } else if (top && (top.score >= 0.40 || (!rawNo && top.nSim >= 0.70 && margin >= 0.08))) {
    confidence = 'medium';
    matchedStudent = top.student;
  }

  // En iyi 5 adayı döndür (henüz okunmayanları öne çıkararak)
  const candidates = scored
    .filter((item) => item.score >= 0.18)
    .slice(0, 5)
    .map((c) => ({
      student: c.student,
      score: c.score,
      reason: c.reason,
    }));

  const isDuplicate = Boolean(matchedStudent && matchedStudent.status === 'graded');

  return {
    student: matchedStudent,
    confidence,
    score: top ? top.score : 0,
    isDuplicate,
    reason: top ? top.reason : 'Eşleşme bulunamadı',
    candidates,
  };
}
