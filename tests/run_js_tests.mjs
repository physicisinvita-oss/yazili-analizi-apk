/**
 * JavaScriptCore (jsc -m) ile çalışan çekirdek modül test paketi.
 * Eşleştirici, sağlama motoru, MEB analiz hesapları, CSV/e-Okul okuyucu ve
 * saf JS .xlsx üreticisini uçtan uca doğrular.
 */

import { matchStudentFromRoster } from '../www/js/student_matcher.js';
import { evaluateScanResult } from '../www/js/score_validator.js';
import { computeExamAnalytics } from '../www/js/analytics.js';
import {
  parseCSV,
  detectColumnsAndHeader,
  extractStudentsFromMapping,
  generateMebAnalysisXlsx,
} from '../www/js/excel_engine.js';
import {
  parseRetryDelaySeconds,
  getFailoverSiblingModels,
  isGemmaModel,
  extractJsonFromText,
  extractTextFromProviderResponse,
  isDailyQuotaExhausted,
  detectProviderFromKey,
} from '../www/js/gemini_vision.js';

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT FAIL: ${msg}`);
}

// TextEncoder polyfill (eski jsc ortamı için güvenlik)
if (typeof globalThis.TextEncoder === 'undefined') {
  globalThis.TextEncoder = class {
    encode(str) {
      const utf8 = unescape(encodeURIComponent(str));
      const out = new Uint8Array(utf8.length);
      for (let i = 0; i < utf8.length; i++) out[i] = utf8.charCodeAt(i);
      return out;
    }
  };
}

const exam = {
  id: 'exam_test',
  title: '9. Sınıf Fizik 1. Dönem 1. Yazılı',
  schoolName: 'Atatürk Anadolu Lisesi',
  subject: 'Fizik',
  academicYear: '2026-2027',
  termLabel: '1. Dönem 1. Yazılı',
  teacherName: 'Öğretmen Test',
  examDate: '2026-11-15',
  passThreshold: 50,
  outcomeWarnThreshold: 50,
  questions: [
    { key: 'S1', label: 'S1', maxScore: 15, outcome: 'FİZ.9.1.1 Alt dallar' },
    { key: 'S2', label: 'S2', maxScore: 15, outcome: 'FİZ.9.1.2 Temel büyüklükler' },
    { key: 'S3', label: 'S3', maxScore: 15, outcome: 'FİZ.9.1.3 Vektörler' },
    { key: 'S4', label: 'S4', maxScore: 20, outcome: 'FİZ.9.2.1 Özkütle' },
    { key: 'S5', label: 'S5', maxScore: 15, outcome: 'FİZ.9.2.2 Dayanıklılık' },
    { key: 'S6', label: 'S6', maxScore: 20, outcome: 'FİZ.9.3.1 Hız & Hareket' },
  ],
};

const roster = [
  { id: 's1', studentNo: '104', fullName: 'Ahmet Yılmaz', section: '9-A', status: 'pending', scores: null, total: null },
  { id: 's2', studentNo: '118', fullName: 'Ayşe Demir', section: '9-A', status: 'graded', scores: [15, 15, 15, 20, 15, 18], total: 98 },
  { id: 's3', studentNo: '125', fullName: 'Burak Çelik', section: '9-A', status: 'graded', scores: [10, 8, 5, 10, 4, 4], total: 41 },
  { id: 's4', studentNo: '219', fullName: 'Eylül Aydın', section: '9-A', status: 'absent', scores: null, total: null },
  { id: 's5', studentNo: '401', fullName: 'Kerem Koç', section: '9-B', status: 'graded', scores: [15, 12, 12, 16, 6, 8], total: 69 },
];

// 1. Öğrenci Eşleştirme Testleri
const m1 = matchStudentFromRoster({ studentNo: '104', fullName: 'Ahmet Yilmaz', section: '9-A' }, roster, '9-A');
assert(m1.student?.id === 's1' && m1.confidence === 'exact', 'Tam numara + Türkçe karakter toleranslı ad eşleşmeli');
assert(!m1.isDuplicate, 'Bekleyen öğrenci duplicate olmamalı');

const m2 = matchStudentFromRoster({ studentNo: '104', fullName: 'Zeynep Karaca', section: '9-A' }, roster, '9-A');
assert(m2.confidence === 'medium', 'Numara tutup ad bambaşka ise medium güven dönmeli');

const m3 = matchStudentFromRoster({ studentNo: '', fullName: 'Ayse Demir', section: '9-A' }, roster, '9-A');
assert(m3.student?.id === 's2' && m3.isDuplicate === true, 'Numarasız ad eşleşmesi ve duplicate algılama çalışmalı');

const m4 = matchStudentFromRoster({ studentNo: '', fullName: 'Ahmot Yilmoz', section: '' }, roster, 'ALL');
assert(m4.student?.id === 's1' && m4.confidence === 'medium', `Kurşun kalem 2 harf hatalı numarasız ad eşleşmesi öğrenciyi bulmalı (gelen: ${m4.student?.id}, ${m4.confidence})`);

// 2. Puan Sağlama & Otomatik Onay Karar Testleri
const eAuto = evaluateScanResult({
  questions: exam.questions,
  rawScores: ['15', '12', '10', '18', '12', '15'],
  rawWrittenTotal: '82',
  matchResult: m1,
  aiConfidence: 'yuksek',
  hadCorrection: false,
  autoSaveEnabled: true,
});
assert(eAuto.decision === 'auto_save' && eAuto.checksumStatus === 'match' && eAuto.computedSum === 82, 'Tam sağlama auto_save dönmeli');

const eBlankTotal = evaluateScanResult({
  questions: exam.questions,
  rawScores: ['15', '12', '10', '18', '12', '15'],
  rawWrittenTotal: null,
  matchResult: m1,
  aiConfidence: 'yuksek',
  hadCorrection: false,
  autoSaveEnabled: true,
});
assert(
  eBlankTotal.decision === 'quick_confirm' && eBlankTotal.checksumStatus === 'no_total' && eBlankTotal.computedSum === 82,
  'TOPLAM boşsa otomatik toplayıp quick_confirm (1-tık onay) dönmeli'
);

const eMismatch = evaluateScanResult({
  questions: exam.questions,
  rawScores: ['15', '12', '10', '18', '12', '15'],
  rawWrittenTotal: '85',
  matchResult: m1,
  aiConfidence: 'yuksek',
  hadCorrection: false,
  autoSaveEnabled: true,
});
assert(eMismatch.decision === 'review' && eMismatch.checksumStatus === 'mismatch', 'Toplam uyuşmazlığı review dönmeli');

const eOverflow = evaluateScanResult({
  questions: exam.questions,
  rawScores: ['25', '12', '10', '18', '12', '15'],
  rawWrittenTotal: '92',
  matchResult: m1,
  aiConfidence: 'yuksek',
  hadCorrection: false,
  autoSaveEnabled: true,
});
assert(eOverflow.decision === 'review' && eOverflow.fieldErrors.includes(0), 'Max puan aşımı fieldErrors içinde yakalanmalı');

const eCorrected = evaluateScanResult({
  questions: exam.questions,
  rawScores: ['15', '12', '10', '18', '12', '15'],
  rawWrittenTotal: '82',
  matchResult: m1,
  aiConfidence: 'yuksek',
  hadCorrection: true,
  autoSaveEnabled: true,
});
assert(eCorrected.decision === 'review', 'Üzeri çizilip düzeltilen rakam review istemeli');

// 3. MEB Analiz Hesaplama Testleri
const stats = computeExamAnalytics(exam, roster);
assert(stats.gradedCount === 3, `gradedCount 3 olmalı, gelen: ${stats.gradedCount}`);
assert(stats.absentCount === 1, `absentCount 1 olmalı, gelen: ${stats.absentCount}`);
assert(stats.pendingCount === 1, `pendingCount 1 olmalı, gelen: ${stats.pendingCount}`);
assert(Math.abs(stats.average - (98 + 41 + 69) / 3) < 0.01, 'Ortalama G ve bekleyenleri hariç tutmalı');
assert(stats.sections.length === 2, '2 şube (9-A, 9-B) analiz edilmeli');
assert(stats.questionStats[5].successRate === ((18 + 4 + 8) / 3 / 20) * 100, 'S6 başarı yüzdesi doğru hesaplanmalı');

// 4. e-Okul Benzeri CSV Başlık Algılama Testi
const eokulCsv = `T.C. MİLLİ EĞİTİM BAKANLIĞI;;;
Atatürk Anadolu Lisesi 9 / A Şubesi Sınıf Listesi;;;
Sıra No;Okul No;Adı;Soyadı
1;104;Ahmet;Yılmaz
2;118;Ayşe;Demir
Toplam Öğrenci Sayısı: 2;;;`;
const rows = parseCSV(eokulCsv);
const det = detectColumnsAndHeader(rows);
assert(det.detectedSection === '9-A', `e-Okul şube algılanmalı, gelen: ${det.detectedSection}`);
assert(det.mapping.no === 1 && det.mapping.firstName === 2 && det.mapping.lastName === 3, 'e-Okul sütun indeksleri Sıra No atlayarak doğru bulunmalı');
const parsedStudents = extractStudentsFromMapping(det.dataRows, det.mapping, det.detectedSection);
assert(parsedStudents.length === 2 && parsedStudents[0].fullName === 'Ahmet Yılmaz', 'Alt toplam satırı elenip 2 öğrenci çıkarılmalı');

// 4b. Tek hücreli üst başlık + geniş veri satırları (eksik sütun regresyon testi)
const unevenRows = [
  ['9-A SINIFI ÖĞRENCİ LİSTESİ'],
  ['1', '', '104', 'Ahmet', '', 'Yılmaz'],
  ['2', '', '118', 'Ayşe', '', 'Demir'],
];
const detUneven = detectColumnsAndHeader(unevenRows);
assert(detUneven.columns.length === 6, `Tüm 6 sütun (A..F) görünmeli, gelen: ${detUneven.columns.length}`);
assert(detUneven.columns[5].letter === 'F' && detUneven.columns[5].sample === 'Yılmaz', 'F sütunu örneği Yılmaz olmalı');
// Ayrı Adı + Soyadı seçildiğinde fullName dolu kalsa bile Adı+Soyadı çalışmalı
const splitTest = extractStudentsFromMapping(
  unevenRows.slice(1),
  { no: 2, fullName: 0, firstName: 3, lastName: 5, section: -1 },
  '9-A'
);
assert(splitTest.length === 2 && splitTest[0].studentNo === '104' && splitTest[0].fullName === 'Ahmet Yılmaz', 'Ayrı Adı+Soyadı eşleştirmesi çalışmalı');

// 5. Gemini 429 kota bekleme süresi ayrıştırma testi
const d1 = parseRetryDelaySeconds('{"error":{"details":[{"retryDelay":"12.4s"}]}}', 0);
assert(d1 === 13, `retryDelay 13 sn olmalı, gelen: ${d1}`);
const d2 = parseRetryDelaySeconds('{"error":{"message":"Please retry in 9.1s."}}', 0);
assert(d2 === 10, `message retry 10 sn olmalı, gelen: ${d2}`);
const d3 = parseRetryDelaySeconds('not-json', 1);
assert(d3 === 15, `fallback attempt 1 -> 15 sn olmalı, gelen: ${d3}`);
const sibs = getFailoverSiblingModels('gemini-2.5-flash', 'ai_studio');
assert(
  sibs.length >= 3 && sibs.includes('gemini-2.5-flash-lite') && sibs.includes('gemma-3-27b-it') && !sibs.includes('gemini-2.5-flash'),
  'Failover zinciri flash-lite ve yüksek kotalı gemma-3-27b-it içermeli'
);
assert(isGemmaModel('gemma-3-27b-it') === true && isGemmaModel('gemini-2.5-flash') === false, 'isGemmaModel doğru ayrım yapmalı');
const parsedGemma = extractJsonFromText('İşte okunan kağıtlar:\n```json\n{"kagitlar":[{"sira":1,"ogrenci_no":"104"}]}\n```\nTeşekkürler.');
assert(parsedGemma.kagitlar?.[0]?.ogrenci_no === '104', 'extractJsonFromText Gemma düz metninden JSON çıkarabilmeli');
assert(isDailyQuotaExhausted('Quota exceeded for metric GenerateRequestsPerDayPerProjectPerModel') === true, 'Günlük RPD tespiti çalışmalı');
assert(isDailyQuotaExhausted('Resource exhausted per minute') === false, 'Dakikalık RPM günlük sanılmamalı');
assert(detectProviderFromKey('nvapi-abc123') === 'nvidia_nim', 'nvapi- NVIDIA NIM olarak algılanmalı');
assert(detectProviderFromKey('sk-or-v1-abc') === 'openrouter', 'sk-or- OpenRouter olarak algılanmalı');
assert(detectProviderFromKey('github_pat_123abc') === 'github_retired', 'github_pat_ kapatılmış GitHub Models olarak algılanmalı');
assert(detectProviderFromKey('AIzaSyTest') === 'ai_studio', 'AIza AI Studio olarak algılanmalı');
assert(detectProviderFromKey('AQ.Ab8Test') === 'vertex_express', 'AQ. Vertex Express olarak algılanmalı');

// 5b. Bozuk / "OK" düz metin yanıtlarının testGeminiConnection / okuma sırasında KESİNLİKLE reddedilmesi
let okRejected = false;
try {
  extractTextFromProviderResponse('OK', 'openrouter');
} catch {
  okRejected = true;
}
assert(okRejected, 'Düz metin "OK" yanıtı JSON hatası fırlatmalı');
const orText = extractTextFromProviderResponse(
  JSON.stringify({ choices: [{ message: { content: 'OK' } }] }),
  'openrouter'
);
assert(orText === 'OK', 'Geçerli OpenRouter JSON yanıtı doğru okunmalı');
const nvSibs = getFailoverSiblingModels('nvidia/nemotron-3.5-super-vl-120b-a12b', 'nvidia_nim');
assert(nvSibs.length >= 2 && nvSibs.includes('google/gemma-4-31b-it'), 'NVIDIA NIM failover zinciri yedek vision modelleri içermeli');
const orSibs = getFailoverSiblingModels('google/gemma-4-31b-it:free', 'openrouter');
assert(orSibs.length >= 2 && orSibs.includes('nvidia/nemotron-3.5-super-vl:free') && orSibs.includes('openrouter/free'), 'OpenRouter failover zinciri güçlü ücretsiz vision modelleri ve openrouter/free yedeğini içermeli');

// 6. Gerçek MEB Çok Sekmeli .xlsx Üretimi (Base64 olarak stdout'a ver -> Python ZIP+xmllint doğrulayacak)
const xlsxBytes = generateMebAnalysisXlsx(exam, roster, 'ALL');
assert(xlsxBytes instanceof Uint8Array && xlsxBytes.length > 2000, '.xlsx binary üretilmeli');
assert(xlsxBytes[0] === 0x50 && xlsxBytes[1] === 0x4b, '.xlsx PK ZIP imzasıyla başlamalı');

// Hex çıktısını özel satırda ver (Python doğrulaması için)
let hex = '';
for (let i = 0; i < xlsxBytes.length; i++) {
  hex += xlsxBytes[i].toString(16).padStart(2, '0');
}
print('JS_UNIT_TESTS_PASSED');
print(`XLSX_HEX:${hex}`);
