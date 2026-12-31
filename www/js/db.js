/**
 * Yazılı Puan Analiz PWA — IndexedDB Kalıcı Depolama, Çoklu Sınav Arşivi ve JSON Yedekleme.
 * Tüm veriler yalnızca cihazın kendi tarayıcı hafızasında (IndexedDB) saklanır.
 */

const DB_NAME = 'YaziliPuanAnalizDB';
const DB_VERSION = 1;

const STORES = {
  EXAMS: 'exams',           // Sınav tanımları (başlık, soru şablonu, kazanımlar, eşikler)
  STUDENTS: 'students',     // Öğrenci listesi + puan kayıtları (examId + okulNo bazlı)
  QUEUE: 'offline_queue',   // İnternet yokken veya seri çekimde biriken fotoğraf kuyruğu
};

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORES.EXAMS)) {
        const examStore = db.createObjectStore(STORES.EXAMS, { keyPath: 'id' });
        examStore.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.STUDENTS)) {
        const stStore = db.createObjectStore(STORES.STUDENTS, { keyPath: 'id' });
        stStore.createIndex('examId', 'examId', { unique: false });
        stStore.createIndex('examSection', ['examId', 'section'], { unique: false });
      }
      if (!db.objectStoreNames.contains(STORES.QUEUE)) {
        const qStore = db.createObjectStore(STORES.QUEUE, { keyPath: 'id' });
        qStore.createIndex('examId', 'examId', { unique: false });
        qStore.createIndex('createdAt', 'createdAt', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('İşlem iptal edildi'));
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// ---------------------------------------------------------------------------
// Varsayılan Sınav Şablonu Oluşturucu
// ---------------------------------------------------------------------------
export function buildDefaultQuestions(count = 6) {
  const n = Math.max(4, Math.min(12, Number(count) || 6));
  const base = Math.floor(100 / n);
  let rem = 100 - base * n;
  const questions = [];
  for (let i = 1; i <= n; i++) {
    const bonus = rem > 0 ? 1 : 0;
    if (rem > 0) rem--;
    questions.push({
      key: `S${i}`,
      label: `S${i}`,
      maxScore: base + bonus,
      outcome: '',
    });
  }
  // 6 soruda yaygın dağılım: 15, 15, 15, 20, 15, 20 (temiz 5'in katları)
  if (n === 6) {
    const preset6 = [15, 15, 15, 20, 15, 20];
    questions.forEach((q, idx) => { q.maxScore = preset6[idx]; });
  } else if (n === 7) {
    const preset7 = [15, 15, 15, 15, 15, 15, 10];
    questions.forEach((q, idx) => { q.maxScore = preset7[idx]; });
  } else if (n === 8) {
    const preset8 = [10, 10, 15, 15, 15, 15, 10, 10];
    questions.forEach((q, idx) => { q.maxScore = preset8[idx]; });
  }
  return questions;
}

export function createExamObject(overrides = {}) {
  const now = new Date().toISOString();
  const questionCount = overrides.questions ? overrides.questions.length : (overrides.questionCount || 6);
  return {
    id: overrides.id || uid('exam'),
    title: overrides.title || '9. Sınıf 1. Dönem 1. Yazılı',
    schoolName: overrides.schoolName || '',
    subject: overrides.subject || 'Fizik',
    academicYear: overrides.academicYear || '2026-2027',
    termLabel: overrides.termLabel || '1. Dönem 1. Yazılı',
    teacherName: overrides.teacherName || '',
    examDate: overrides.examDate || now.slice(0, 10),
    passThreshold: Number.isFinite(overrides.passThreshold) ? overrides.passThreshold : 50,
    outcomeWarnThreshold: Number.isFinite(overrides.outcomeWarnThreshold) ? overrides.outcomeWarnThreshold : 50,
    questions: overrides.questions || buildDefaultQuestions(questionCount),
    createdAt: overrides.createdAt || now,
    updatedAt: now,
  };
}

// ---------------------------------------------------------------------------
// Sınav CRUD
// ---------------------------------------------------------------------------
export async function listExams() {
  const db = await openDB();
  const tx = db.transaction(STORES.EXAMS, 'readonly');
  const all = await reqPromise(tx.objectStore(STORES.EXAMS).getAll());
  return all.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}

export async function getExam(examId) {
  const db = await openDB();
  const tx = db.transaction(STORES.EXAMS, 'readonly');
  return reqPromise(tx.objectStore(STORES.EXAMS).get(examId));
}

export async function saveExam(exam) {
  const db = await openDB();
  exam.updatedAt = new Date().toISOString();
  const tx = db.transaction(STORES.EXAMS, 'readwrite');
  tx.objectStore(STORES.EXAMS).put(exam);
  await txDone(tx);
  return exam;
}

export async function deleteExam(examId) {
  const db = await openDB();
  const students = await listStudentsByExam(examId);
  const queueItems = await listQueueByExam(examId);
  const tx = db.transaction([STORES.EXAMS, STORES.STUDENTS, STORES.QUEUE], 'readwrite');
  tx.objectStore(STORES.EXAMS).delete(examId);
  const stStore = tx.objectStore(STORES.STUDENTS);
  for (const s of students) stStore.delete(s.id);
  const qStore = tx.objectStore(STORES.QUEUE);
  for (const q of queueItems) qStore.delete(q.id);
  await txDone(tx);
}

// ---------------------------------------------------------------------------
// Öğrenci & Puan Kaydı CRUD
// ---------------------------------------------------------------------------
export async function listStudentsByExam(examId) {
  const db = await openDB();
  const tx = db.transaction(STORES.STUDENTS, 'readonly');
  const idx = tx.objectStore(STORES.STUDENTS).index('examId');
  const list = await reqPromise(idx.getAll(examId));
  return list.sort((a, b) => {
    const secCmp = String(a.section || '').localeCompare(String(b.section || ''), 'tr');
    if (secCmp !== 0) return secCmp;
    const na = parseInt(a.studentNo, 10);
    const nb = parseInt(b.studentNo, 10);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
    return String(a.studentNo || '').localeCompare(String(b.studentNo || ''), 'tr');
  });
}

export async function saveStudent(student) {
  const db = await openDB();
  student.updatedAt = new Date().toISOString();
  const tx = db.transaction(STORES.STUDENTS, 'readwrite');
  tx.objectStore(STORES.STUDENTS).put(student);
  await txDone(tx);
  return student;
}

export async function bulkSaveStudents(students) {
  const db = await openDB();
  const now = new Date().toISOString();
  const tx = db.transaction(STORES.STUDENTS, 'readwrite');
  const store = tx.objectStore(STORES.STUDENTS);
  for (const st of students) {
    st.updatedAt = now;
    store.put(st);
  }
  await txDone(tx);
}

export async function deleteStudent(studentId) {
  const db = await openDB();
  const tx = db.transaction(STORES.STUDENTS, 'readwrite');
  tx.objectStore(STORES.STUDENTS).delete(studentId);
  await txDone(tx);
}

export async function deleteSectionStudents(examId, section) {
  const all = await listStudentsByExam(examId);
  const targets = all.filter((s) => (s.section || 'Genel') === section);
  const db = await openDB();
  const tx = db.transaction(STORES.STUDENTS, 'readwrite');
  const store = tx.objectStore(STORES.STUDENTS);
  for (const s of targets) store.delete(s.id);
  await txDone(tx);
  return targets.length;
}

/**
 * Yeni yüklenen öğrenci listesini mevcut sınavın öğrencileriyle birleştirir.
 * Aynı (examId + section + studentNo) varsa mevcut puanları korur, ad/soyad günceller.
 */
export async function upsertStudentRoster(examId, incomingRows, replaceMode = false) {
  const existing = await listStudentsByExam(examId);
  const byKey = new Map();
  for (const st of existing) {
    const key = `${String(st.section || 'Genel').trim().toUpperCase()}::${String(st.studentNo || '').trim()}`;
    byKey.set(key, st);
  }

  const now = new Date().toISOString();
  const toPut = [];
  let added = 0;
  let updated = 0;

  for (const row of incomingRows) {
    const no = String(row.studentNo || '').trim();
    const fullName = String(row.fullName || '').trim();
    const section = String(row.section || 'Genel').trim() || 'Genel';
    if (!no && !fullName) continue;

    const key = `${section.toUpperCase()}::${no}`;
    const prev = byKey.get(key);
    if (prev && !replaceMode) {
      prev.fullName = fullName || prev.fullName;
      prev.section = section;
      prev.updatedAt = now;
      toPut.push(prev);
      updated++;
    } else {
      toPut.push({
        id: prev ? prev.id : uid('st'),
        examId,
        studentNo: no,
        fullName,
        section,
        status: 'pending',      // 'pending' | 'graded' | 'review' | 'absent'
        scores: null,           // number[] uzunluğu exam.questions.length
        total: null,            // number | null
        writtenTotal: null,     // Kağıtta öğretmenin yazdığı TOPLAM (varsa)
        ocrMeta: null,          // { confidence, notes, rawName, rawNo, checksumOk, hadCorrection }
        thumbnail: null,        // Kırpılmış puan şeridinin küçük JPEG data URL'i
        updatedAt: now,
      });
      added++;
    }
  }

  const db = await openDB();
  const tx = db.transaction(STORES.STUDENTS, 'readwrite');
  const store = tx.objectStore(STORES.STUDENTS);
  if (replaceMode) {
    for (const s of existing) store.delete(s.id);
  }
  for (const st of toPut) store.put(st);
  await txDone(tx);
  return { added, updated, total: toPut.length };
}

// ---------------------------------------------------------------------------
// Çevrimdışı Fotoğraf Kuyruğu CRUD
// ---------------------------------------------------------------------------
export async function listQueueByExam(examId) {
  const db = await openDB();
  const tx = db.transaction(STORES.QUEUE, 'readonly');
  const idx = tx.objectStore(STORES.QUEUE).index('examId');
  const items = await reqPromise(idx.getAll(examId));
  return items.sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
}

export async function addToOfflineQueue({ examId, sectionHint, imageDataUrl, thumbnailDataUrl, source = 'camera' }) {
  const db = await openDB();
  const item = {
    id: uid('q'),
    examId,
    sectionHint: sectionHint || '',
    imageDataUrl,
    thumbnailDataUrl: thumbnailDataUrl || imageDataUrl,
    source,
    status: 'waiting', // 'waiting' | 'error'
    errorMessage: '',
    createdAt: new Date().toISOString(),
  };
  const tx = db.transaction(STORES.QUEUE, 'readwrite');
  tx.objectStore(STORES.QUEUE).put(item);
  await txDone(tx);
  return item;
}

export async function updateQueueItem(item) {
  const db = await openDB();
  const tx = db.transaction(STORES.QUEUE, 'readwrite');
  tx.objectStore(STORES.QUEUE).put(item);
  await txDone(tx);
}

export async function removeQueueItem(id) {
  const db = await openDB();
  const tx = db.transaction(STORES.QUEUE, 'readwrite');
  tx.objectStore(STORES.QUEUE).delete(id);
  await txDone(tx);
}

export async function clearQueueByExam(examId) {
  const items = await listQueueByExam(examId);
  const db = await openDB();
  const tx = db.transaction(STORES.QUEUE, 'readwrite');
  const store = tx.objectStore(STORES.QUEUE);
  for (const it of items) store.delete(it.id);
  await txDone(tx);
}

// ---------------------------------------------------------------------------
// Tam JSON Yedekle / Geri Yükle
// ---------------------------------------------------------------------------
export async function exportFullBackup() {
  const db = await openDB();
  const tx = db.transaction([STORES.EXAMS, STORES.STUDENTS, STORES.QUEUE], 'readonly');
  const [exams, students, queue] = await Promise.all([
    reqPromise(tx.objectStore(STORES.EXAMS).getAll()),
    reqPromise(tx.objectStore(STORES.STUDENTS).getAll()),
    reqPromise(tx.objectStore(STORES.QUEUE).getAll()),
  ]);
  return {
    app: 'YaziliPuanAnalizPWA',
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    exams,
    students,
    queue,
  };
}

export async function importFullBackup(backupObj, merge = true) {
  if (!backupObj || !Array.isArray(backupObj.exams) || !Array.isArray(backupObj.students)) {
    throw new Error('Geçersiz yedek dosyası biçimi.');
  }
  const db = await openDB();
  const tx = db.transaction([STORES.EXAMS, STORES.STUDENTS, STORES.QUEUE], 'readwrite');
  const examStore = tx.objectStore(STORES.EXAMS);
  const stStore = tx.objectStore(STORES.STUDENTS);
  const qStore = tx.objectStore(STORES.QUEUE);

  if (!merge) {
    examStore.clear();
    stStore.clear();
    qStore.clear();
  }
  for (const ex of backupObj.exams) examStore.put(ex);
  for (const st of backupObj.students) stStore.put(st);
  if (Array.isArray(backupObj.queue)) {
    for (const q of backupObj.queue) qStore.put(q);
  }
  await txDone(tx);
  return {
    exams: backupObj.exams.length,
    students: backupObj.students.length,
    queue: Array.isArray(backupObj.queue) ? backupObj.queue.length : 0,
  };
}

// ---------------------------------------------------------------------------
// Örnek Demo Sınavı (Kullanıcı API anahtarı girmeden uygulamayı & Excel'i test edebilsin)
// ---------------------------------------------------------------------------
export async function seedDemoExam() {
  const exam = createExamObject({
    title: '9. Sınıf Fizik 1. Dönem 1. Yazılı (Demo)',
    schoolName: 'Atatürk Anadolu Lisesi',
    subject: 'Fizik',
    academicYear: '2026-2027',
    termLabel: '1. Dönem 1. Yazılı',
    teacherName: 'Fizik Zümresi',
    questions: [
      { key: 'S1', label: 'S1', maxScore: 15, outcome: 'FİZ.9.1.1 Fizik biliminin alt dalları' },
      { key: 'S2', label: 'S2', maxScore: 15, outcome: 'FİZ.9.1.2 Temel ve türetilmiş büyüklükler' },
      { key: 'S3', label: 'S3', maxScore: 15, outcome: 'FİZ.9.1.3 Skaler ve vektörel büyüklükler' },
      { key: 'S4', label: 'S4', maxScore: 20, outcome: 'FİZ.9.2.1 Kütle, hacim ve özkütle hesapları' },
      { key: 'S5', label: 'S5', maxScore: 15, outcome: 'FİZ.9.2.2 Dayanıklılık, adezyon ve kohezyon' },
      { key: 'S6', label: 'S6', maxScore: 20, outcome: 'FİZ.9.3.1 Konum, yer değiştirme ve hız' },
    ],
  });
  await saveExam(exam);

  const demoRows = [
    { no: '104', name: 'Ahmet Yılmaz', sec: '9-A', status: 'graded', scores: [15, 12, 10, 18, 12, 15], writtenTotal: 82 },
    { no: '118', name: 'Ayşe Demir', sec: '9-A', status: 'graded', scores: [15, 15, 15, 20, 15, 18], writtenTotal: 98 },
    { no: '125', name: 'Burak Çelik', sec: '9-A', status: 'graded', scores: [10, 8, 5, 10, 6, 4], writtenTotal: 43 },
    { no: '142', name: 'Defne Şahin', sec: '9-A', status: 'graded', scores: [12, 15, 12, 14, 10, 12], writtenTotal: 75 },
    { no: '205', name: 'Emir Öztürk', sec: '9-A', status: 'graded', scores: [15, 10, 8, 12, 5, 6], writtenTotal: 56 },
    { no: '219', name: 'Eylül Aydın', sec: '9-A', status: 'absent', scores: null, writtenTotal: null },
    { no: '225', name: 'Furkan Arslan', sec: '9-A', status: 'graded', scores: [10, 12, 6, 8, 4, 5], writtenTotal: 45 },
    { no: '312', name: 'Zeynep Yıldız', sec: '9-A', status: 'pending', scores: null, writtenTotal: null },
    { no: '401', name: 'Kerem Koç', sec: '9-B', status: 'graded', scores: [15, 14, 12, 16, 10, 14], writtenTotal: 81 },
    { no: '415', name: 'Melis Kaya', sec: '9-B', status: 'graded', scores: [12, 10, 10, 12, 6, 8], writtenTotal: 58 },
    { no: '428', name: 'Yusuf Aksoy', sec: '9-B', status: 'graded', scores: [8, 6, 4, 6, 0, 4], writtenTotal: 28 },
    { no: '439', name: 'Elif Güneş', sec: '9-B', status: 'graded', scores: [15, 15, 14, 18, 12, 16], writtenTotal: 90 },
  ];

  const students = demoRows.map((r) => ({
    id: uid('st'),
    examId: exam.id,
    studentNo: r.no,
    fullName: r.name,
    section: r.sec,
    status: r.status,
    scores: r.scores,
    total: r.scores ? r.scores.reduce((a, b) => a + b, 0) : null,
    writtenTotal: r.writtenTotal,
    ocrMeta: r.status === 'graded' ? { confidence: 'yuksek', checksumOk: true, notes: 'Demo verisi' } : null,
    thumbnail: null,
  }));
  await bulkSaveStudents(students);
  return exam;
}
