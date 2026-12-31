/**
 * Yazılı Puan Okuyucu & MEB Analiz PWA — Ana Uygulama Orkestrasyonu.
 */

import {
  buildDefaultQuestions,
  createExamObject,
  listExams,
  saveExam,
  deleteExam,
  listStudentsByExam,
  saveStudent,
  bulkSaveStudents,
  deleteStudent,
  deleteSectionStudents,
  upsertStudentRoster,
  listQueueByExam,
  addToOfflineQueue,
  updateQueueItem,
  removeQueueItem,
  clearQueueByExam,
  exportFullBackup,
  importFullBackup,
  seedDemoExam,
  uid,
} from './db.js';
import { matchStudentFromRoster, normalizeTurkish } from './student_matcher.js';
import { evaluateScanResult, parseScoreInt } from './score_validator.js';
import { computeExamAnalytics } from './analytics.js';
import {
  readSpreadsheetFile,
  detectColumnsAndHeader,
  buildColumnMetadata,
  guessMappingForHeaderRow,
  extractStudentsFromMapping,
  generateMebAnalysisXlsx,
} from './excel_engine.js';
import { captureCroppedFromVideo, processImageFile, buildExamBatchCollage } from './image_processor.js';
import {
  GEMINI_MODELS,
  detectProviderFromKey,
  fetchAvailableGeminiModels,
  readExamSheetWithGemini,
  readExamBatchCollageWithGemini,
  testGeminiConnection,
} from './gemini_vision.js';
import {
  checkLocalOcrStatus,
  readExamSheetLocally,
  saveFileNativeAndroid,
  isAndroidNativeApp,
} from './local_ocr.js';
import {
  feedbackShutter,
  feedbackAutoSaved,
  feedbackQuickConfirm,
  feedbackWarning,
} from './audio_haptic.js';

const SETTINGS_KEY = 'yazili_analiz_settings_v1';

const DEFAULT_SETTINGS = {
  ocrEngine: 'gemini', // 'gemini' (önerilen) | 'auto' | 'local_only'
  apiKey: '',
  apiProvider: 'auto', // 'auto' | 'ai_studio' | 'vertex_express'
  model: 'gemma-3-27b-it',
  cachedModels: [],
  autoSave: true,
  privacyNoNames: false,
  rosterHint: true,
  enhanceContrast: true,
  saveThumbnail: true,
  sound: true,
  haptic: true,
  activeExamId: '',
};

const state = {
  settings: { ...DEFAULT_SETTINGS },
  exams: [],
  activeExam: null,
  students: [],
  queue: [],
  activeTab: 'scan',
  scanSection: 'ALL',
  scanMode: 'instant', // 'instant' | 'queue'
  listSection: 'ALL',
  listSearch: '',
  listStatusFilter: 'all',
  analyticsSection: 'ALL',
  // Kamera & yerel çevrimdışı motor durumu (Android ML Kit veya Mac Apple Vision)
  mediaStream: null,
  torchEnabled: false,
  cameraAvailable: false,
  localOcrAvailable: false,
  localOcrEngine: '', // 'android_mlkit' | 'mac_vision' | ''
  localOcrLabel: '',
  isBusy: false,
  bgJobs: [],
  bgWorkerRunning: false,
  bgStatusText: '',
  lastGradedStudentId: null,
  queueAbortController: null,
  // Modallar
  reviewContext: null,
  pendingReviewBatch: [],
  importContext: null,
  deferredInstallPrompt: null,
};

// DOM kısayolu
const $ = (id) => document.getElementById(id);

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ---------------------------------------------------------------------------
// Ayarlar Yükleme / Kaydetme
// ---------------------------------------------------------------------------
function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (raw) {
      state.settings = { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
    }
  } catch {
    state.settings = { ...DEFAULT_SETTINGS };
  }
  // Eski sürümden kalan rastgele openrouter/free seçimini tek seferlik güçlü Gemma 4 31B Vision'a yükselt
  if (
    detectProviderFromKey(state.settings.apiKey) === 'openrouter' &&
    state.settings.model === 'openrouter/free' &&
    !state.settings.migratedOrDedicated
  ) {
    state.settings.model = 'google/gemma-4-31b-it:free';
    state.settings.migratedOrDedicated = true;
    persistSettings();
  }
}

function persistSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(state.settings));
  } catch {
    // Depolama doluysa sessiz geç
  }
}

// ---------------------------------------------------------------------------
// Toast Bildirimleri
// ---------------------------------------------------------------------------
function showToast(message, type = 'info', action = null, durationMs = 3600) {
  const stack = $('toastStack');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  const span = document.createElement('span');
  span.textContent = message;
  el.appendChild(span);

  if (action && action.label && typeof action.onClick === 'function') {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.type = 'button';
    btn.textContent = action.label;
    btn.addEventListener('click', () => {
      el.remove();
      action.onClick();
    });
    el.appendChild(btn);
  }

  stack.appendChild(el);
  setTimeout(() => {
    if (el.parentNode) el.remove();
  }, durationMs);
}

// ---------------------------------------------------------------------------
// Veri Yenileme & Üst Çubuk Güncelleme
// ---------------------------------------------------------------------------
async function reloadActiveExamData() {
  state.exams = await listExams();
  if (state.exams.length === 0) {
    const first = createExamObject({ title: '9. Sınıf 1. Dönem 1. Yazılı', questionCount: 6 });
    await saveExam(first);
    state.exams = [first];
  }

  const wantedId = state.settings.activeExamId;
  state.activeExam = state.exams.find((e) => e.id === wantedId) || state.exams[0];
  state.settings.activeExamId = state.activeExam.id;
  persistSettings();

  state.students = await listStudentsByExam(state.activeExam.id);
  state.queue = await listQueueByExam(state.activeExam.id);

  // Mevcut şubeler değiştiyse filtreyi doğrula
  const secs = getUniqueSections();
  if (state.scanSection !== 'ALL' && !secs.includes(state.scanSection)) state.scanSection = 'ALL';
  if (state.listSection !== 'ALL' && !secs.includes(state.listSection)) state.listSection = 'ALL';
  if (state.analyticsSection !== 'ALL' && !secs.includes(state.analyticsSection)) state.analyticsSection = 'ALL';

  renderAll();
}

function getUniqueSections() {
  const set = new Set();
  for (const s of state.students) {
    set.add(s.section || 'Genel');
  }
  return Array.from(set).sort((a, b) => a.localeCompare(b, 'tr'));
}

function renderAll() {
  renderTopbar();
  renderScanControls();
  renderStudentList();
  renderAnalytics();
  renderExamsTab();
}

function renderTopbar() {
  const exam = state.activeExam;
  $('topbarExamTitle').textContent = exam ? exam.title : 'Yazılı Puan Okuyucu';

  const online = navigator.onLine;
  const badge = $('onlineBadge');
  badge.textContent = online ? 'Çevrimiçi' : 'Çevrimdışı';
  badge.className = `dot-badge ${online ? 'online' : 'offline'}`;

  const graded = state.students.filter((s) => s.status === 'graded' || s.status === 'review').length;
  const absent = state.students.filter((s) => s.status === 'absent').length;
  const total = state.students.length;
  const doneText = absent > 0
    ? `${graded}/${total} okundu (${absent} G)`
    : `${graded}/${total} okundu`;
  $('topbarProgress').textContent = doneText;
}

// ---------------------------------------------------------------------------
// Sekme Geçişi & Kamera Yaşam Döngüsü
// ---------------------------------------------------------------------------
function switchTab(tabName) {
  state.activeTab = tabName;
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `tab-${tabName}`);
  });
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });

  if (tabName === 'scan') {
    startCamera();
  } else {
    stopCamera();
  }

  if (tabName === 'analytics') renderAnalytics();
  if (tabName === 'list') renderStudentList();
  if (tabName === 'exams') renderExamsTab();
}

async function startCamera() {
  if (state.mediaStream) return;
  const fallback = $('cameraFallback');
  const overlay = $('cameraOverlay');
  const video = $('cameraVideo');

  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    state.cameraAvailable = false;
    fallback.classList.remove('hidden');
    overlay.classList.add('hidden');
    $('cameraFallbackReason').textContent =
      window.isSecureContext
        ? 'Bu tarayıcı canlı kamerayı desteklemiyor. Aşağıdan telefonun kendi kamerasıyla fotoğraf çekip okutabilirsiniz.'
        : 'Canlı kamera çerçevesi telefonlarda güvenlik gereği HTTPS adresi ister. Şimdilik telefon kamerasıyla çekebilir veya uygulamayı Netlify Drop / GitHub Pages üzerinden HTTPS ile açabilirsiniz.';
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      },
      audio: false,
    });
    state.mediaStream = stream;
    state.cameraAvailable = true;
    video.srcObject = stream;
    await video.play().catch(() => {});
    fallback.classList.add('hidden');
    overlay.classList.remove('hidden');

    // Flaş (torch) desteği kontrolü
    const track = stream.getVideoTracks()[0];
    const caps = track && typeof track.getCapabilities === 'function' ? track.getCapabilities() : {};
    $('btnTorch').classList.toggle('hidden', !caps.torch);
    state.torchEnabled = false;
    $('btnTorch').classList.remove('active');
  } catch (err) {
    state.cameraAvailable = false;
    fallback.classList.remove('hidden');
    overlay.classList.add('hidden');
    $('cameraFallbackReason').textContent =
      `Kamera açılamadı (${err?.name || 'İzin reddedildi'}). Tarayıcı ayarlarından kamera izni verebilir veya aşağıdan standart kamera / galeri ile devam edebilirsiniz.`;
  }
}

function stopCamera() {
  if (!state.mediaStream) return;
  state.mediaStream.getTracks().forEach((t) => t.stop());
  state.mediaStream = null;
  state.torchEnabled = false;
  const video = $('cameraVideo');
  if (video) video.srcObject = null;
}

async function toggleTorch() {
  if (!state.mediaStream) return;
  const track = state.mediaStream.getVideoTracks()[0];
  if (!track || typeof track.applyConstraints !== 'function') return;
  try {
    state.torchEnabled = !state.torchEnabled;
    await track.applyConstraints({ advanced: [{ torch: state.torchEnabled }] });
    $('btnTorch').classList.toggle('active', state.torchEnabled);
  } catch {
    state.torchEnabled = false;
    $('btnTorch').classList.remove('active');
  }
}

// ---------------------------------------------------------------------------
// Sekme 1: Kamera Kontrol & Çekim
// ---------------------------------------------------------------------------
function resolveActiveOcrEngine() {
  const pref = state.settings.ocrEngine || 'auto';
  const hasKey = Boolean(state.settings.apiKey.trim());
  if (pref === 'local_only' || pref === 'mac_vision') {
    return state.localOcrAvailable ? state.localOcrEngine : 'none';
  }
  if (pref === 'gemini') {
    return hasKey && navigator.onLine ? 'gemini' : 'none';
  }
  // auto: Gemini anahtarı + internet varsa Gemini; yoksa cihaz içi çevrimdışı OCR (Android ML Kit / Mac Vision)!
  if (hasKey && navigator.onLine) return 'gemini';
  if (state.localOcrAvailable) return state.localOcrEngine;
  return 'none';
}

function getActiveEngineLabel(engine) {
  if (engine === 'android_mlkit') return 'Android ML Kit';
  if (engine === 'mac_vision') return 'Mac Apple Vision';
  if (engine === 'gemini') {
    const prov = detectProviderFromKey(state.settings.apiKey);
    if (prov === 'openrouter') return 'OpenRouter Vision';
    if (prov === 'nvidia_nim') return 'NVIDIA Vision';
    return 'Gemini Vision';
  }
  return 'Kuyruk';
}

function renderScanControls() {
  const secs = getUniqueSections();
  const sel = $('scanSectionSelect');
  const options = [`<option value="ALL">Tüm Şubeler (${state.students.length})</option>`];
  for (const sec of secs) {
    const cnt = state.students.filter((s) => (s.section || 'Genel') === sec).length;
    options.push(`<option value="${escapeHtml(sec)}">${escapeHtml(sec)} (${cnt})</option>`);
  }
  sel.innerHTML = options.join('');
  sel.value = state.scanSection;

  const engine = resolveActiveOcrEngine();

  // Mod butonları
  $('btnModeInstant').classList.toggle('active', state.scanMode === 'instant');
  $('btnModeQueue').classList.toggle('active', state.scanMode === 'queue');
  $('btnShutter').classList.toggle('queue-mode', state.scanMode === 'queue' || engine === 'none');

  // Kuyruk rozeti
  const qBadge = $('queueBadgeCount');
  qBadge.textContent = String(state.queue.length);
  qBadge.classList.toggle('hidden', state.queue.length === 0);

  // Dinamik kılavuz sütunları (S1..Sn + TOPLAM)
  const qList = state.activeExam?.questions || [];
  $('guideBandGrid').innerHTML =
    qList.map((q) => `<span>${escapeHtml(q.label)}</span>`).join('') +
    '<span class="total-cell">TOPLAM</span>';

  // Uyarı / Durum şeridi
  const alertEl = $('scanAlertBanner');
  if (state.students.length === 0) {
    alertEl.classList.remove('hidden');
    alertEl.style.background = 'rgba(245, 158, 11, 0.16)';
    alertEl.style.color = '#fde68a';
    alertEl.innerHTML = `
      <span>Henüz öğrenci Excel listesi yüklenmedi.</span>
      <button type="button" id="btnAlertLoadExcel">Excel Yükle</button>
    `;
    $('btnAlertLoadExcel').addEventListener('click', () => triggerExcelUpload());
  } else if (engine === 'android_mlkit' || engine === 'mac_vision') {
    alertEl.classList.remove('hidden');
    alertEl.style.background = 'rgba(34, 197, 94, 0.18)';
    alertEl.style.color = '#bbf7d0';
    alertEl.innerHTML = `
      <span>${escapeHtml(getActiveEngineLabel(engine))} aktif (Çevrimdışı / API anahtarsız)</span>
      <button type="button" id="btnAlertOpenKey" style="background:#22c55e;color:#052e16;">Motor</button>
    `;
    $('btnAlertOpenKey').addEventListener('click', openSettingsModal);
  } else if (!state.settings.apiKey.trim()) {
    alertEl.classList.remove('hidden');
    alertEl.style.background = 'rgba(245, 158, 11, 0.16)';
    alertEl.style.color = '#fde68a';
    alertEl.innerHTML = `
      <span>Otomatik okuma için Gemini API anahtarı girin (veya kuyruğa çekin).</span>
      <button type="button" id="btnAlertOpenKey">Ayarlar</button>
    `;
    $('btnAlertOpenKey').addEventListener('click', openSettingsModal);
  } else if (!navigator.onLine) {
    alertEl.classList.remove('hidden');
    alertEl.style.background = 'rgba(245, 158, 11, 0.16)';
    alertEl.style.color = '#fde68a';
    alertEl.innerHTML = `
      <span>Çevrimdışı mod: Çekilen kağıtlar kuyruğa kaydedilir.</span>
      <button type="button" id="btnAlertViewQueue">Kuyruk (${state.queue.length})</button>
    `;
    $('btnAlertViewQueue').addEventListener('click', openQueueModal);
  } else {
    alertEl.classList.add('hidden');
  }

  $('cameraStatusText').textContent =
    state.scanMode === 'queue' || engine === 'none'
      ? 'Kuyruğa Çek Modu: Kağıtları hızla çekin, sonra tek tıkla okuyun'
      : `${getActiveEngineLabel(engine)} hazır — beklemeden art arda çekebilirsiniz`;

  renderBgStatusBar();

  $('guideHintTop').textContent = state.settings.privacyNoNames
    ? 'KVKK Gizlilik Modu: Sadece Öğrenci No ve Puan Çizelgesini çerçeveye alın'
    : 'Adı Soyadı, Öğrenci No ve Puan Çizelgesini çerçeveye hizalayın';

  // Son okunan öğrenci hızlı takip çubuğu
  const lastEl = $('lastScannedStrip');
  const lastSt = state.lastGradedStudentId
    ? state.students.find((s) => s.id === state.lastGradedStudentId && (s.status === 'graded' || s.status === 'review'))
    : null;
  if (lastSt) {
    lastEl.classList.remove('hidden');
    lastEl.innerHTML = `
      <span>✓ Son: <strong>${escapeHtml(lastSt.studentNo)} ${escapeHtml(lastSt.fullName)}</strong> (${lastSt.total} puan)</span>
      <button type="button" id="btnEditLastScanned">Düzenle</button>
    `;
    $('btnEditLastScanned').addEventListener('click', () => openManualEditModal(lastSt.id));
  } else {
    lastEl.classList.add('hidden');
  }
}

function flashGuide(kind) {
  const gf = $('guideFrame');
  if (!gf) return;
  gf.classList.remove('flash-ok', 'flash-warn');
  void gf.offsetWidth;
  gf.classList.add(kind === 'ok' ? 'flash-ok' : 'flash-warn');
  setTimeout(() => gf.classList.remove('flash-ok', 'flash-warn'), 550);
}

function setScanBusy(busy, text = 'Gemini el yazısını okuyor...') {
  state.isBusy = busy;
  $('scanBusyText').textContent = text;
  $('scanBusyOverlay').classList.toggle('hidden', !busy);
  $('btnShutter').disabled = busy;
}

async function handleShutterClick() {
  if (state.isBusy) return;
  if (!state.cameraAvailable) {
    $('inputNativeCamera').click();
    return;
  }

  feedbackShutter(state.settings);
  let captured;
  try {
    captured = captureCroppedFromVideo($('cameraVideo'), $('guideFrame'), state.settings.enhanceContrast);
  } catch (err) {
    showToast(err.message || 'Görüntü yakalanamadı.', 'err');
    return;
  }

  await handleCapturedImage(captured, 'camera');
}

function renderBgStatusBar() {
  const bar = $('bgStatusBar');
  if (!bar) return;
  const activeCount = state.bgJobs.length + (state.bgWorkerRunning ? 1 : 0);
  const reviewCount = state.pendingReviewBatch.length;

  if (activeCount === 0 && reviewCount === 0) {
    bar.classList.add('hidden');
    return;
  }

  bar.classList.remove('hidden');
  bar.classList.toggle('has-reviews', reviewCount > 0 && activeCount === 0);

  const leftParts = [];
  if (activeCount > 0) {
    leftParts.push(state.bgStatusText || `⏳ ${activeCount} kağıt arka planda okunuyor...`);
  }
  if (reviewCount > 0) {
    leftParts.push(`⚠ ${reviewCount} kağıt onay bekliyor`);
  }

  bar.innerHTML = `
    <span>${escapeHtml(leftParts.join('  •  '))}</span>
    ${reviewCount > 0 ? '<button type="button" id="btnOpenPendingReviews">İncele (' + reviewCount + ')</button>' : ''}
  `;

  if (reviewCount > 0) {
    $('btnOpenPendingReviews').addEventListener('click', () => {
      if (state.reviewContext || state.pendingReviewBatch.length === 0) return;
      const nextItem = state.pendingReviewBatch.shift();
      renderBgStatusBar();
      openReviewModal(nextItem);
    });
  }
}

async function handleCapturedImage(captured, source = 'camera') {
  const engine = resolveActiveOcrEngine();
  const shouldQueue = state.scanMode === 'queue' || engine === 'none';

  if (shouldQueue) {
    await addToOfflineQueue({
      examId: state.activeExam.id,
      sectionHint: state.scanSection === 'ALL' ? '' : state.scanSection,
      imageDataUrl: captured.imageDataUrl,
      thumbnailDataUrl: captured.thumbnailDataUrl,
      source,
    });
    state.queue = await listQueueByExam(state.activeExam.id);
    renderScanControls();
    flashGuide('ok');
    const reason = !navigator.onLine && !state.localOcrAvailable
      ? 'Çevrimdışı kuyruğa kaydedildi'
      : (engine === 'none' ? 'Okuma motoru seçilmedi — kuyruğa kaydedildi' : 'Kuyruğa eklendi');
    showToast(`${reason} (${state.queue.length} kağıt)`, 'ok', {
      label: 'Kuyruğu Aç',
      onClick: openQueueModal,
    });
    return;
  }

  // BEKLEMEDEN SERİ OKUMA: Kamera kilitlenmez; fotoğraf arka planda okunurken hemen sonraki kağıda geçebilirsiniz!
  flashGuide('ok');
  state.bgJobs.push({
    id: uid('bg'),
    captured,
    sectionHint: state.scanSection,
    engine,
    source,
  });
  renderBgStatusBar();
  runBackgroundScanWorker();
}

async function runBackgroundScanWorker() {
  if (state.bgWorkerRunning) return;
  state.bgWorkerRunning = true;

  while (state.bgJobs.length > 0) {
    const job = state.bgJobs.shift();
    const remainingAfter = state.bgJobs.length;
    state.bgStatusText =
      remainingAfter > 0
        ? `⏳ Okunuyor (+${remainingAfter} sırada)...`
        : `⏳ ${getActiveEngineLabel(job.engine)} okuyor...`;
    renderBgStatusBar();

    try {
      const outcome = await analyzeSingleImage(job.captured, job.sectionHint, job.engine, {
        onRetryWait: (sec, attempt, max, kind, nextModel) => {
          state.bgStatusText =
            kind === 'yedek_model' || kind === 'sunucu'
              ? `↻ Yedek modele geçiliyor (${nextModel || `${attempt}/${max}`})...`
              : `⏳ Ücretsiz kota bekleniyor (${sec} sn)...`;
          renderBgStatusBar();
        },
      });

      if (outcome.evalResult.decision === 'auto_save' && outcome.matchResult.student) {
        await commitGradedStudent({
          student: outcome.matchResult.student,
          scores: outcome.evalResult.scores,
          writtenTotal: outcome.evalResult.writtenTotal,
          ocrMeta: outcome.ocrMeta,
          thumbnail: state.settings.saveThumbnail ? job.captured.thumbnailDataUrl : null,
          status: 'graded',
        });
        feedbackAutoSaved(state.settings);
        const st = outcome.matchResult.student;
        showToast(
          `✓ ${st.studentNo} ${st.fullName} — ${outcome.evalResult.computedSum} puan`,
          'ok',
          { label: 'Düzenle', onClick: () => openManualEditModal(st.id) },
          3500
        );
      } else {
        const reviewPayload = {
          mode: outcome.evalResult.decision,
          captured: job.captured,
          geminiData: outcome.geminiData,
          matchResult: outcome.matchResult,
          evalResult: outcome.evalResult,
          queueItemId: null,
        };
        if (outcome.evalResult.decision === 'quick_confirm') {
          feedbackQuickConfirm(state.settings);
        } else {
          feedbackWarning(state.settings);
        }

        // Eğer başka kağıt sırada değilse ve şu an açık modal yoksa anında onay kartını aç;
        // seri çekim devam ediyorsa kamerayı bölmeden "Onay Bekleyenler" şeridine ekle!
        if (!state.reviewContext && state.bgJobs.length === 0 && state.activeTab === 'scan') {
          openReviewModal(reviewPayload);
        } else {
          state.pendingReviewBatch.push(reviewPayload);
          renderBgStatusBar();
        }
      }

      // Arka arkaya seri çekimlerde Google hız sınırına takılmamak için 0.6 sn yumuşak nefes
      if (job.engine === 'gemini' && state.bgJobs.length > 0) {
        await new Promise((r) => setTimeout(r, 600));
      }
    } catch (err) {
      // Tüm otomatik yedek model denemelerine rağmen okunamadıysa fotoğrafı kaybetmeden kuyruğa at!
      await addToOfflineQueue({
        examId: state.activeExam.id,
        sectionHint: job.sectionHint === 'ALL' ? '' : job.sectionHint,
        imageDataUrl: job.captured.imageDataUrl,
        thumbnailDataUrl: job.captured.thumbnailDataUrl,
        source: job.source,
      });
      state.queue = await listQueueByExam(state.activeExam.id);
      renderScanControls();
      feedbackWarning(state.settings);
      showToast(`${err.message}`, 'warn', {
        label: 'Kuyruk',
        onClick: openQueueModal,
      }, 5000);
    }
  }

  state.bgWorkerRunning = false;
  state.bgStatusText = '';
  renderBgStatusBar();
}

function evaluateParsedGeminiData(geminiData, sectionHint = 'ALL') {
  const matchResult = matchStudentFromRoster(
    {
      studentNo: geminiData.studentNo,
      fullName: geminiData.fullName,
      section: geminiData.section,
      matchedNoHint: geminiData.matchedNoHint,
    },
    state.students,
    sectionHint || 'ALL'
  );

  const evalResult = evaluateScanResult({
    questions: state.activeExam.questions,
    rawScores: geminiData.rawScores,
    rawWrittenTotal: geminiData.rawWrittenTotal,
    matchResult,
    aiConfidence: geminiData.aiConfidence,
    hadCorrection: geminiData.hadCorrection,
    autoSaveEnabled: state.settings.autoSave,
  });

  const ocrMeta = {
    confidence: geminiData.aiConfidence,
    notes: geminiData.notes,
    rawNo: geminiData.studentNo,
    rawName: geminiData.fullName,
    rawSection: geminiData.section,
    checksumStatus: evalResult.checksumStatus,
    hadCorrection: geminiData.hadCorrection,
  };

  return { geminiData, matchResult, evalResult, ocrMeta };
}

async function analyzeSingleImage(captured, sectionHint = 'ALL', engine = null, options = {}) {
  const activeEngine = engine || resolveActiveOcrEngine();
  let geminiData;

  if (activeEngine === 'android_mlkit' || activeEngine === 'mac_vision') {
    geminiData = await readExamSheetLocally({
      imageDataUrl: captured.imageDataUrl,
      exam: state.activeExam,
      localEngine: activeEngine,
    });
  } else {
    const rosterForHint = state.settings.rosterHint
      ? (sectionHint && sectionHint !== 'ALL'
          ? state.students.filter((s) => (s.section || 'Genel') === sectionHint)
          : state.students)
      : [];

    geminiData = await readExamSheetWithGemini({
      apiKey: state.settings.apiKey,
      model: state.settings.model,
      apiProvider: state.settings.apiProvider || 'auto',
      cachedModels: state.settings.cachedModels || [],
      imageDataUrl: captured.imageDataUrl,
      exam: state.activeExam,
      rosterHintList: rosterForHint,
      privacyNoNames: Boolean(state.settings.privacyNoNames),
      onRetryWait: options.onRetryWait,
      signal: options.signal,
      onModelResolved: (newModel, liveModels, newProvider) => {
        state.settings.model = newModel;
        if (newProvider) state.settings.apiProvider = newProvider;
        if (Array.isArray(liveModels) && liveModels.length > 0) {
          state.settings.cachedModels = liveModels;
        }
        persistSettings();
        showToast(`Yedek modele otomatik geçildi: ${newModel}`, 'info');
      },
    });
  }

  return evaluateParsedGeminiData(geminiData, sectionHint);
}

async function handleGalleryFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f.type.startsWith('image/'));
  if (files.length === 0) return;

  const engine = resolveActiveOcrEngine();

  // Tek fotoğraf + Anında Oku + aktif motor varsa direkt oku
  if (files.length === 1 && state.scanMode === 'instant' && engine !== 'none') {
    setScanBusy(true, 'Fotoğraf hazırlanıyor...');
    try {
      const processed = await processImageFile(files[0], state.settings.enhanceContrast);
      setScanBusy(false);
      await handleCapturedImage(processed, 'gallery');
    } catch (err) {
      setScanBusy(false);
      showToast(err.message || 'Fotoğraf işlenemedi.', 'err');
    }
    return;
  }

  // Çoklu fotoğraf veya kuyruk modu -> Hepsini güvenle kuyruğa al
  setScanBusy(true, `${files.length} fotoğraf hazırlanıyor...`);
  let added = 0;
  for (let i = 0; i < files.length; i++) {
    $('scanBusyText').textContent = `Fotoğraflar hazırlanıyor (${i + 1}/${files.length})...`;
    try {
      const processed = await processImageFile(files[i], state.settings.enhanceContrast);
      await addToOfflineQueue({
        examId: state.activeExam.id,
        sectionHint: state.scanSection === 'ALL' ? '' : state.scanSection,
        imageDataUrl: processed.imageDataUrl,
        thumbnailDataUrl: processed.thumbnailDataUrl,
        source: 'gallery',
      });
      added++;
    } catch {
      // Bozuk görseli atla
    }
  }
  setScanBusy(false);
  state.queue = await listQueueByExam(state.activeExam.id);
  renderScanControls();
  showToast(`${added} fotoğraf kuyruğa eklendi.`, 'ok');
  openQueueModal();

  // Aktif motor + Anında mod varsa toplu okumayı hemen başlat
  if (added > 0 && state.scanMode === 'instant' && engine !== 'none') {
    processOfflineQueue();
  }
}

async function commitGradedStudent({ student, scores, writtenTotal, ocrMeta, thumbnail, status = 'graded' }) {
  const cleanScores = scores.map((v) => Math.max(0, parseScoreInt(v) ?? 0));
  const total = cleanScores.reduce((a, b) => a + b, 0);
  student.scores = cleanScores;
  student.total = total;
  student.writtenTotal = writtenTotal ?? null;
  student.status = status;
  if (ocrMeta) student.ocrMeta = ocrMeta;
  if (thumbnail !== undefined && thumbnail !== null) student.thumbnail = thumbnail;
  await saveStudent(student);
  state.lastGradedStudentId = student.id;
  state.students = await listStudentsByExam(state.activeExam.id);
  renderAll();
}

// ---------------------------------------------------------------------------
// Modal 1: Hızlı 1-Tık Onay & Düzeltme + Elle Düzenleme
// ---------------------------------------------------------------------------
function openReviewModal({ mode, captured, geminiData, matchResult, evalResult, queueItemId, existingStudent }) {
  const selectedStudent = existingStudent || matchResult?.student || null;
  const qList = state.activeExam.questions || [];
  const initScores = existingStudent
    ? (Array.isArray(existingStudent.scores) ? [...existingStudent.scores] : new Array(qList.length).fill(0))
    : [...evalResult.scores];

  state.reviewContext = {
    mode, // 'quick_confirm' | 'review' | 'manual_edit' | 'queue_manual'
    captured,
    geminiData,
    matchResult,
    evalResult,
    queueItemId: queueItemId || null,
    selectedStudentId: selectedStudent ? selectedStudent.id : null,
    scores: initScores,
    writtenTotal: existingStudent ? existingStudent.writtenTotal : evalResult?.writtenTotal ?? null,
    fieldErrors: evalResult?.fieldErrors || [],
  };

  // Başlık & Alt Başlık
  if (mode === 'quick_confirm') {
    $('reviewModalTitle').textContent = 'Hızlı Onay (TOPLAM Boş)';
    $('reviewModalSubtitle').textContent = 'Soru puanları otomatik toplandı; kontrol edip tek dokunuşla onaylayın.';
  } else if (mode === 'manual_edit') {
    $('reviewModalTitle').textContent = 'Öğrenci Puanı Düzenle';
    $('reviewModalSubtitle').textContent = 'Puanları güncelleyebilir veya Girmedi (G) işaretleyebilirsiniz.';
  } else if (mode === 'queue_manual') {
    $('reviewModalTitle').textContent = 'Fotoğraftan Elle Puan Girişi';
    $('reviewModalSubtitle').textContent = 'İnternet olmadan kırpılmış fotoğrafa bakarak puanları girin.';
  } else {
    $('reviewModalTitle').textContent = 'Kontrol ve Düzeltme Gerekli';
    $('reviewModalSubtitle').textContent = 'Lütfen sarı/kırmızı uyarıları kontrol edip onaylayın.';
  }

  // Kırpılmış kağıt görüntüsü
  const imgSrc = captured?.imageDataUrl || captured?.thumbnailDataUrl || existingStudent?.thumbnail || '';
  if (imgSrc) {
    $('reviewImage').src = imgSrc;
    $('reviewImageWrap').classList.remove('hidden');
  } else {
    $('reviewImageWrap').classList.add('hidden');
  }

  // Uyarılar
  const warnBox = $('reviewWarnings');
  const warnings = [];
  if (evalResult?.warnings?.length) warnings.push(...evalResult.warnings);
  if (geminiData?.notes) warnings.push(`Yapay Zekâ Notu: ${geminiData.notes}`);

  if (warnings.length > 0) {
    warnBox.classList.remove('hidden');
    const isHard = evalResult?.checksumStatus === 'mismatch' || (evalResult?.fieldErrors?.length || 0) > 0;
    warnBox.className = `warning-list ${isHard ? 'hard-error' : ''}`;
    warnBox.innerHTML = `<ul>${warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join('')}</ul>`;
  } else if (mode === 'quick_confirm') {
    warnBox.classList.remove('hidden');
    warnBox.className = 'warning-list';
    warnBox.innerHTML = 'TOPLAM kutusu boş bırakıldığı için puanlar otomatik toplandı. Doğruysa aşağıdan tek dokunuşla onaylayın.';
  } else {
    warnBox.classList.add('hidden');
  }

  // Ham OCR öğrenci bilgisi
  if (geminiData) {
    const mdlTag = geminiData.usedModel ? ` • [${geminiData.usedModel}]` : '';
    $('reviewOcrRawInfo').textContent =
      `Kağıttan okunan: No "${geminiData.studentNo || '-'}" • Ad "${geminiData.fullName || '-'}"${geminiData.section ? ` • Şube "${geminiData.section}"` : ''}${mdlTag}`;
  } else {
    $('reviewOcrRawInfo').textContent = '';
  }

  // Aday öğrenci chip'leri (en yakın adaylar + henüz okunmayanlar)
  renderReviewStudentArea();
  renderReviewScoreInputs();

  // Alt butonlar
  const isManual = mode === 'manual_edit';
  $('btnReviewAbsent').classList.toggle('hidden', !isManual);
  $('btnReviewClear').classList.toggle('hidden', !isManual);
  $('reviewStudentPicker').classList.toggle('hidden', Boolean(selectedStudent));
  $('reviewStudentSearch').value = '';
  if (!selectedStudent) renderStudentPickerResults('');

  $('reviewModal').classList.remove('hidden');
}

function renderReviewStudentArea() {
  const ctx = state.reviewContext;
  if (!ctx) return;
  const st = state.students.find((s) => s.id === ctx.selectedStudentId);
  $('reviewSelectedStudent').textContent = st
    ? `${st.studentNo} • ${st.fullName} (${st.section || 'Genel'})`
    : 'Öğrenci seçilmedi — aşağıdan seçin';

  // Adaylar (matchResult.candidates + yoksa ilk okunmayan 5 öğrenci)
  const chipsWrap = $('reviewCandidateChips');
  let cands = (ctx.matchResult?.candidates || []).map((c) => c.student);
  if (cands.length === 0 && ctx.mode !== 'manual_edit') {
    cands = state.students.filter((s) => s.status === 'pending').slice(0, 5);
  }
  if (cands.length > 0 && ctx.mode !== 'manual_edit') {
    chipsWrap.innerHTML = cands
      .map(
        (c) => `
      <button type="button" class="cand-chip ${c.id === ctx.selectedStudentId ? 'selected' : ''}" data-cand-id="${escapeHtml(c.id)}">
        ${escapeHtml(c.studentNo)} ${escapeHtml(c.fullName)}
      </button>`
      )
      .join('');
    chipsWrap.querySelectorAll('.cand-chip').forEach((btn) => {
      btn.addEventListener('click', () => {
        ctx.selectedStudentId = btn.dataset.candId;
        $('reviewStudentPicker').classList.add('hidden');
        renderReviewStudentArea();
      });
    });
  } else {
    chipsWrap.innerHTML = '';
  }
}

function renderStudentPickerResults(query) {
  const ctx = state.reviewContext;
  const qNorm = normalizeTurkish(query);
  const filtered = state.students
    .filter((s) => {
      if (!qNorm) return true;
      return (
        normalizeTurkish(s.fullName).includes(qNorm) ||
        String(s.studentNo || '').includes(qNorm) ||
        normalizeTurkish(s.section).includes(qNorm)
      );
    })
    .sort((a, b) => {
      // Okunmamışları öne al
      if (a.status === 'pending' && b.status !== 'pending') return -1;
      if (b.status === 'pending' && a.status !== 'pending') return 1;
      return 0;
    })
    .slice(0, 25);

  const box = $('reviewStudentResults');
  if (filtered.length === 0) {
    box.innerHTML = '<div class="picker-row"><span>Eşleşen öğrenci yok</span></div>';
    return;
  }
  box.innerHTML = filtered
    .map((s) => {
      const tag = s.status === 'graded' ? `${s.total}p` : (s.status === 'absent' ? 'G' : 'Bekliyor');
      return `<div class="picker-row" data-pick-id="${escapeHtml(s.id)}">
        <span><strong>${escapeHtml(s.studentNo)}</strong> ${escapeHtml(s.fullName)} (${escapeHtml(s.section)})</span>
        <span class="tiny-muted">${tag}</span>
      </div>`;
    })
    .join('');

  box.querySelectorAll('.picker-row[data-pick-id]').forEach((row) => {
    row.addEventListener('click', () => {
      if (!ctx) return;
      ctx.selectedStudentId = row.dataset.pickId;
      $('reviewStudentPicker').classList.add('hidden');
      renderReviewStudentArea();
    });
  });
}

function renderReviewScoreInputs() {
  const ctx = state.reviewContext;
  if (!ctx) return;
  const qList = state.activeExam.questions || [];
  const grid = $('reviewScoreInputs');

  grid.innerHTML = qList
    .map((q, idx) => {
      const val = ctx.scores[idx] ?? 0;
      const isErr = val < 0 || val > q.maxScore || ctx.fieldErrors.includes(idx);
      return `<div class="score-box ${isErr ? 'has-error' : ''}" data-sbox="${idx}">
        <div class="score-box-label">
          <span>${escapeHtml(q.label)}</span>
          <span>/${q.maxScore}</span>
        </div>
        <input type="number" inputmode="numeric" min="0" max="${q.maxScore}" value="${val}" data-sidx="${idx}" aria-label="${escapeHtml(q.label)} puanı" />
        <div class="score-quick-row">
          <button type="button" class="score-quick-btn" data-qset="${idx}:0">0</button>
          <button type="button" class="score-quick-btn" data-qset="${idx}:${q.maxScore}">${q.maxScore}</button>
        </div>
      </div>`;
    })
    .join('');

  const inputs = Array.from(grid.querySelectorAll('input[data-sidx]'));
  const applyScoreValue = (idx, numVal) => {
    ctx.scores[idx] = Number.isNaN(numVal) ? 0 : numVal;
    const maxQ = qList[idx]?.maxScore ?? 100;
    const box = grid.querySelector(`.score-box[data-sbox="${idx}"]`);
    if (box) box.classList.toggle('has-error', ctx.scores[idx] < 0 || ctx.scores[idx] > maxQ);
    updateReviewTotalsUI();
  };

  inputs.forEach((inp, i) => {
    inp.addEventListener('focus', () => inp.select());
    inp.addEventListener('input', () => {
      const idx = Number(inp.dataset.sidx);
      const val = inp.value === '' ? 0 : parseInt(inp.value, 10);
      applyScoreValue(idx, val);
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (i + 1 < inputs.length) {
          inputs[i + 1].focus();
        } else {
          saveReviewModal();
        }
      }
    });
  });

  grid.querySelectorAll('[data-qset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const [idxStr, valStr] = btn.dataset.qset.split(':');
      const idx = Number(idxStr);
      const val = Number(valStr);
      const inp = grid.querySelector(`input[data-sidx="${idx}"]`);
      if (inp) inp.value = String(val);
      applyScoreValue(idx, val);
    });
  });

  updateReviewTotalsUI();
}

function updateReviewTotalsUI() {
  const ctx = state.reviewContext;
  if (!ctx) return;
  const sum = ctx.scores.reduce((a, b) => a + (Number(b) || 0), 0);
  $('reviewComputedTotal').textContent = String(sum);
  $('btnReviewSave').textContent = `Onayla ve Kaydet (${sum})`;

  const pill = $('reviewChecksumPill');
  const wtBox = $('reviewWrittenTotalBox');
  if (ctx.writtenTotal !== null && ctx.writtenTotal !== undefined) {
    wtBox.classList.remove('hidden');
    $('reviewWrittenTotalVal').textContent = String(ctx.writtenTotal);
    if (sum === ctx.writtenTotal) {
      pill.textContent = 'Sağlama Tamam ✓';
      pill.className = 'status-pill ok';
    } else {
      pill.textContent = `Fark: ${sum - ctx.writtenTotal > 0 ? '+' : ''}${sum - ctx.writtenTotal}`;
      pill.className = 'status-pill err';
    }
  } else {
    wtBox.classList.add('hidden');
    pill.textContent = 'Otomatik Toplam';
    pill.className = 'status-pill warn';
  }
}

function openManualEditModal(studentId) {
  const st = state.students.find((s) => s.id === studentId);
  if (!st) return;
  openReviewModal({
    mode: 'manual_edit',
    captured: st.thumbnail ? { thumbnailDataUrl: st.thumbnail } : null,
    geminiData: st.ocrMeta
      ? { studentNo: st.ocrMeta.rawNo, fullName: st.ocrMeta.rawName, section: st.ocrMeta.rawSection, notes: st.ocrMeta.notes }
      : null,
    matchResult: { student: st, candidates: [] },
    evalResult: null,
    queueItemId: null,
    existingStudent: st,
  });
}

function closeReviewModal() {
  $('reviewImageWrap').classList.remove('zoomed');
  $('reviewModal').classList.add('hidden');
  state.reviewContext = null;
  renderBgStatusBar();
  // Toplu kuyruk veya arka plan onayından bekleyen başka kart varsa sıradakini aç
  if (state.pendingReviewBatch.length > 0) {
    const nextItem = state.pendingReviewBatch.shift();
    renderBgStatusBar();
    setTimeout(() => openReviewModal(nextItem), 160);
  }
}

async function saveReviewModal() {
  const ctx = state.reviewContext;
  if (!ctx) return;
  const st = state.students.find((s) => s.id === ctx.selectedStudentId);
  if (!st) {
    showToast('Lütfen listeden bir öğrenci seçin.', 'warn');
    $('reviewStudentPicker').classList.remove('hidden');
    renderStudentPickerResults('');
    return;
  }

  const qList = state.activeExam.questions || [];
  for (let i = 0; i < qList.length; i++) {
    const val = Number(ctx.scores[i] ?? 0);
    if (val < 0 || val > qList[i].maxScore) {
      showToast(`${qList[i].label} puanı 0 ile ${qList[i].maxScore} arasında olmalıdır.`, 'err');
      return;
    }
  }

  const thumb = state.settings.saveThumbnail
    ? (ctx.captured?.thumbnailDataUrl || st.thumbnail || null)
    : null;

  await commitGradedStudent({
    student: st,
    scores: ctx.scores,
    writtenTotal: ctx.writtenTotal,
    ocrMeta: ctx.geminiData
      ? {
          confidence: ctx.geminiData.aiConfidence || 'manuel',
          notes: ctx.geminiData.notes || '',
          rawNo: ctx.geminiData.studentNo || '',
          rawName: ctx.geminiData.fullName || '',
          rawSection: ctx.geminiData.section || '',
          checksumStatus: ctx.writtenTotal === null ? 'no_total' : (ctx.scores.reduce((a, b) => a + b, 0) === ctx.writtenTotal ? 'match' : 'override'),
        }
      : st.ocrMeta,
    thumbnail: thumb,
    status: 'graded',
  });

  if (ctx.queueItemId) {
    await removeQueueItem(ctx.queueItemId);
    state.queue = await listQueueByExam(state.activeExam.id);
    renderScanControls();
    renderQueueModalList();
  }

  feedbackAutoSaved(state.settings);
  showToast(`${st.studentNo} ${st.fullName} — ${st.total} puan kaydedildi.`, 'ok');
  closeReviewModal();
}

// ---------------------------------------------------------------------------
// Modal 2: Çevrimdışı Fotoğraf Kuyruğu
// ---------------------------------------------------------------------------
function openQueueModal() {
  renderQueueModalList();
  $('queueModal').classList.remove('hidden');
}

function closeQueueModal() {
  $('queueModal').classList.add('hidden');
}

function renderQueueModalList() {
  const listEl = $('queueList');
  const count = state.queue.length;
  $('queueModalSub').textContent =
    count > 0
      ? `${count} fotoğraf okunmayı bekliyor`
      : 'Kuyrukta bekleyen fotoğraf yok';
  const engine = resolveActiveOcrEngine();
  const engineLbl = engine === 'android_mlkit' ? 'ML Kit' : (engine === 'mac_vision' ? 'Mac Vision' : 'AI');
  const colSize = 3;
  const collageToggle = $('queueUseCollage');
  const wantCollage = !collageToggle || collageToggle.checked;
  $('btnProcessQueue').disabled = count === 0;
  if (count === 0) {
    $('btnProcessQueue').textContent = 'Kuyruk Boş';
  } else if (engine === 'gemini' && count >= 2 && wantCollage) {
    const reqCount = Math.ceil(count / colSize);
    $('btnProcessQueue').textContent = `${count} Kağıdı 3'lü Kolajla Oku (${reqCount} İstek)`;
  } else {
    $('btnProcessQueue').textContent = `Kuyruktaki ${count} Kağıdı Tek Tek Oku (${engineLbl})`;
  }

  if (count === 0) {
    listEl.innerHTML = `<div class="empty-state"><p>İnternet yokken veya "Seri Kuyruk" modunda çektiğiniz yazılı kağıtları burada birikir.</p></div>`;
    return;
  }

  listEl.innerHTML = state.queue
    .map((item, idx) => {
      const time = item.createdAt ? new Date(item.createdAt).toLocaleTimeString('tr-TR', { hour: '2-digit', minute: '2-digit' }) : '';
      return `<div class="queue-item">
        <img src="${item.thumbnailDataUrl}" alt="Kuyruk #${idx + 1}" />
        <div class="queue-item-info">
          <div><strong>Kağıt #${idx + 1}</strong> • ${time} ${item.sectionHint ? `• ${escapeHtml(item.sectionHint)}` : ''}</div>
          ${item.errorMessage ? `<div class="queue-item-err">${escapeHtml(item.errorMessage)}</div>` : '<div class="tiny-muted">Okunmayı bekliyor</div>'}
        </div>
        <div class="row-inline gap-xs">
          <button type="button" class="btn btn-secondary btn-xs" data-q-manual="${escapeHtml(item.id)}">Elle Gir</button>
          <button type="button" class="btn btn-danger-outline btn-xs" data-q-del="${escapeHtml(item.id)}">Sil</button>
        </div>
      </div>`;
    })
    .join('');

  listEl.querySelectorAll('[data-q-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await removeQueueItem(btn.dataset.qDel);
      state.queue = await listQueueByExam(state.activeExam.id);
      renderScanControls();
      renderQueueModalList();
    });
  });

  listEl.querySelectorAll('[data-q-manual]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const item = state.queue.find((q) => q.id === btn.dataset.qManual);
      if (!item) return;
      closeQueueModal();
      openReviewModal({
        mode: 'queue_manual',
        captured: { imageDataUrl: item.imageDataUrl, thumbnailDataUrl: item.thumbnailDataUrl },
        geminiData: null,
        matchResult: { student: null, candidates: [] },
        evalResult: {
          scores: new Array(state.activeExam.questions.length).fill(0),
          writtenTotal: null,
          warnings: [],
          fieldErrors: [],
        },
        queueItemId: item.id,
      });
    });
  });
}

async function processOfflineQueue() {
  const engine = resolveActiveOcrEngine();
  if (engine === 'none') {
    if (!navigator.onLine) {
      showToast('İnternet bağlantısı yok. Bağlanınca tekrar deneyin.', 'warn');
    } else {
      showToast('Önce Ayarlardan Gemini API anahtarınızı girin veya Mac Vision sunucusunu başlatın.', 'warn');
      openSettingsModal();
    }
    return;
  }
  if (state.queue.length === 0) return;

  const items = [...state.queue];
  const progWrap = $('queueProgressWrap');
  const progBar = $('queueProgressBar');
  const progLabel = $('queueProgressLabel');
  const progPct = $('queueProgressPct');
  const abortCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  state.queueAbortController = abortCtrl;
  progWrap.classList.remove('hidden');
  $('btnProcessQueue').disabled = true;

  let autoCount = 0;
  let errorCount = 0;
  let stoppedByUser = false;
  const toReview = [];

  const handleParsedQueueItem = async (item, outcome) => {
    if (outcome.evalResult.decision === 'auto_save' && outcome.matchResult.student) {
      await commitGradedStudent({
        student: outcome.matchResult.student,
        scores: outcome.evalResult.scores,
        writtenTotal: outcome.evalResult.writtenTotal,
        ocrMeta: outcome.ocrMeta,
        thumbnail: state.settings.saveThumbnail ? item.thumbnailDataUrl : null,
        status: 'graded',
      });
      await removeQueueItem(item.id);
      autoCount++;
    } else {
      toReview.push({
        mode: outcome.evalResult.decision,
        captured: { imageDataUrl: item.imageDataUrl, thumbnailDataUrl: item.thumbnailDataUrl },
        geminiData: outcome.geminiData,
        matchResult: outcome.matchResult,
        evalResult: outcome.evalResult,
        queueItemId: item.id,
      });
    }
  };

  // Kurşun kalem öğrenci ad-soyad ve numaraları net okunsun diye 3'lü yüksek netlikte (1280px) kolaj veya tek tek okuma
  const collageToggle = $('queueUseCollage');
  const useCollage = engine === 'gemini' && items.length >= 2 && (!collageToggle || collageToggle.checked);
  const batchSize = useCollage ? 3 : 1;
  const collageWidth = 1280;
  let processedSoFar = 0;

  for (let start = 0; start < items.length; start += batchSize) {
    if (abortCtrl?.signal?.aborted) {
      stoppedByUser = true;
      break;
    }

    const chunk = items.slice(start, start + batchSize);
    const pct = Math.round((Math.min(items.length, start + chunk.length) / items.length) * 100);
    progPct.textContent = `${pct}%`;
    progBar.style.width = `${pct}%`;

    if (useCollage && chunk.length >= 2) {
      const rangeLbl = `${start + 1}–${start + chunk.length}/${items.length}`;
      progLabel.textContent = `3'lü Net Kolaj okunuyor (${rangeLbl})...`;
      try {
        const collage = await buildExamBatchCollage(chunk.map((c) => c.imageDataUrl), collageWidth);
        const sectionHint = chunk[0].sectionHint || state.scanSection;
        const rosterBase = state.settings.rosterHint
          ? (sectionHint && sectionHint !== 'ALL'
              ? state.students.filter((s) => (s.section || 'Genel') === sectionHint)
              : state.students)
          : [];
        const rosterForHint = rosterBase;

        const batchParsed = await readExamBatchCollageWithGemini({
          apiKey: state.settings.apiKey,
          model: state.settings.model,
          apiProvider: state.settings.apiProvider || 'auto',
          cachedModels: state.settings.cachedModels || [],
          collageDataUrl: collage.imageDataUrl,
          sheetCount: chunk.length,
          exam: state.activeExam,
          rosterHintList: rosterForHint,
          privacyNoNames: Boolean(state.settings.privacyNoNames),
          signal: abortCtrl?.signal,
          onRetryWait: (sec, attempt, max, kind, nextModel) => {
            progLabel.textContent =
              kind === 'yedek_model'
                ? `Yedek modele geçiliyor (${nextModel || `${attempt}/${max}`}) • Paket ${rangeLbl}`
                : `Ücretsiz kota bekleniyor (${sec} sn) • Paket ${rangeLbl}`;
          },
          onModelResolved: (newModel, liveModels, newProvider) => {
            state.settings.model = newModel;
            if (newProvider) state.settings.apiProvider = newProvider;
            if (Array.isArray(liveModels) && liveModels.length > 0) state.settings.cachedModels = liveModels;
            persistSettings();
            showToast(`Yedek modele otomatik geçildi: ${newModel}`, 'info');
          },
        });

        for (let k = 0; k < chunk.length; k++) {
          const item = chunk[k];
          const parsed = batchParsed[k];
          if (parsed) {
            const outcome = evaluateParsedGeminiData(parsed, item.sectionHint || state.scanSection);
            await handleParsedQueueItem(item, outcome);
          } else {
            errorCount++;
            item.status = 'error';
            item.errorMessage = 'Kolajda bu kağıt eksik döndü — tekrar deneyin.';
            await updateQueueItem(item);
          }
        }
        processedSoFar += chunk.length;

        if (start + batchSize < items.length && !abortCtrl?.signal?.aborted) {
          await new Promise((r) => setTimeout(r, 900));
        }
        continue;
      } catch (err) {
        if (abortCtrl?.signal?.aborted) {
          stoppedByUser = true;
          break;
        }
        // Kolaj token/boyut sınırına takıldıysa pes etme — bu paketteki kağıtları otomatik tek tek oku!
        progLabel.textContent = `Kolaj sınırı aşıldı, bu ${chunk.length} kağıt tek tek okunuyor...`;
        // continue yapma -> hemen aşağıdaki tekil okuma döngüsüne ak!
      }
    }

    // Tekil okuma (kuyrukta 1 kağıt varsa veya yerel ML Kit/Mac Vision seçiliyse)
    for (const item of chunk) {
      if (abortCtrl?.signal?.aborted) {
        stoppedByUser = true;
        break;
      }
      processedSoFar++;
      progLabel.textContent = `${getActiveEngineLabel(engine)} okuyor: ${processedSoFar} / ${items.length}...`;
      try {
        const outcome = await analyzeSingleImage(
          { imageDataUrl: item.imageDataUrl, thumbnailDataUrl: item.thumbnailDataUrl },
          item.sectionHint || state.scanSection,
          engine,
          {
            signal: abortCtrl?.signal,
            onRetryWait: (sec, attempt, max, kind, nextModel) => {
              progLabel.textContent =
                kind === 'yedek_model'
                  ? `Yedek modele geçiliyor (${nextModel || `${attempt}/${max}`}) • Kağıt ${processedSoFar}/${items.length}`
                  : `Ücretsiz kota bekleniyor (${sec} sn) • Kağıt ${processedSoFar}/${items.length}`;
            },
          }
        );
        await handleParsedQueueItem(item, outcome);
      } catch (err) {
        if (abortCtrl?.signal?.aborted) {
          stoppedByUser = true;
          break;
        }
        errorCount++;
        item.status = 'error';
        item.errorMessage = err.message || 'Okuma hatası';
        await updateQueueItem(item);
      }
    }
  }

  state.queueAbortController = null;
  progWrap.classList.add('hidden');
  state.queue = await listQueueByExam(state.activeExam.id);
  renderScanControls();
  renderQueueModalList();

  const summaryParts = [];
  if (stoppedByUser) summaryParts.push('Durduruldu');
  if (autoCount > 0) summaryParts.push(`${autoCount} otomatik kaydedildi`);
  if (toReview.length > 0) summaryParts.push(`${toReview.length} onay bekliyor`);
  if (errorCount > 0) summaryParts.push(`${errorCount} hata`);
  showToast(summaryParts.join(' • ') || 'İşlem tamamlandı.', toReview.length > 0 || errorCount > 0 ? 'warn' : 'ok', null, 5000);

  if (toReview.length > 0) {
    closeQueueModal();
    const first = toReview.shift();
    state.pendingReviewBatch = toReview;
    feedbackQuickConfirm(state.settings);
    openReviewModal(first);
  } else if (autoCount > 0) {
    feedbackAutoSaved(state.settings);
  }
}

// ---------------------------------------------------------------------------
// Sekme 2: Öğrenci Listesi & Puanlar
// ---------------------------------------------------------------------------
function renderStudentList() {
  const secs = getUniqueSections();
  const pillsEl = $('listSectionPills');
  const pillHtml = [
    `<button type="button" class="pill ${state.listSection === 'ALL' ? 'active' : ''}" data-lsec="ALL">Tümü (${state.students.length})</button>`,
    ...secs.map((sec) => {
      const c = state.students.filter((s) => (s.section || 'Genel') === sec).length;
      return `<button type="button" class="pill ${state.listSection === sec ? 'active' : ''}" data-lsec="${escapeHtml(sec)}">${escapeHtml(sec)} (${c})</button>`;
    }),
  ];
  pillsEl.innerHTML = pillHtml.join('');
  pillsEl.querySelectorAll('.pill').forEach((p) => {
    p.addEventListener('click', () => {
      state.listSection = p.dataset.lsec;
      renderStudentList();
    });
  });

  const inSection = state.listSection === 'ALL'
    ? state.students
    : state.students.filter((s) => (s.section || 'Genel') === state.listSection);

  const gradedCount = inSection.filter((s) => s.status === 'graded' || s.status === 'review').length;
  const pendingCount = inSection.filter((s) => s.status === 'pending').length;
  const absentCount = inSection.filter((s) => s.status === 'absent').length;

  $('listSummaryText').textContent =
    inSection.length === 0
      ? 'Bu sınavda henüz öğrenci yok. Excel listenizi yükleyin.'
      : `${inSection.length} öğrenci • ${gradedCount} okundu • ${pendingCount} bekliyor • ${absentCount} girmedi (G)`;

  // Kalanları toplu 'G' işaretleme çubuğu
  const bulkBar = $('pendingBulkBar');
  if (pendingCount > 0 && gradedCount > 0) {
    bulkBar.classList.remove('hidden');
    $('pendingBulkText').textContent = `${pendingCount} öğrenci henüz okunmadı.`;
  } else {
    bulkBar.classList.add('hidden');
  }

  // Arama + durum filtresi
  const qNorm = normalizeTurkish(state.listSearch);
  const filtered = inSection.filter((s) => {
    if (state.listStatusFilter !== 'all' && s.status !== state.listStatusFilter) return false;
    if (!qNorm) return true;
    return (
      normalizeTurkish(s.fullName).includes(qNorm) ||
      String(s.studentNo || '').includes(qNorm)
    );
  });

  const container = $('studentListContainer');
  if (state.students.length === 0) {
    container.innerHTML = `
      <div class="empty-state">
        <p>Öğrenci listeniz henüz boş. e-Okul'dan indirdiğiniz Excel (.xlsx / .xls / .csv) listesini tek tıkla yükleyebilirsiniz.</p>
        <div class="row-inline gap-xs" style="justify-content:center;">
          <button type="button" class="btn btn-primary btn-sm" id="btnEmptyUploadExcel">Excel Listesi Yükle</button>
          <button type="button" class="btn btn-secondary btn-sm" id="btnEmptyLoadDemo">Demo Verisiyle Dene</button>
        </div>
      </div>`;
    $('btnEmptyUploadExcel').addEventListener('click', triggerExcelUpload);
    $('btnEmptyLoadDemo').addEventListener('click', handleSeedDemo);
    return;
  }

  if (filtered.length === 0) {
    container.innerHTML = '<div class="empty-state"><p>Bu filtreye uyan öğrenci bulunamadı.</p></div>';
    return;
  }

  const qList = state.activeExam?.questions || [];
  const passThr = Number(state.activeExam?.passThreshold ?? 50);

  container.innerHTML = filtered
    .map((st) => {
      let badgeHtml = '<span class="score-badge pending">Bekliyor</span>';
      if (st.status === 'absent') {
        badgeHtml = '<span class="score-badge absent">G</span>';
      } else if (st.status === 'graded' || st.status === 'review') {
        const passCls = (st.total ?? 0) >= passThr ? 'pass' : 'fail';
        badgeHtml = `<span class="score-badge ${passCls}">${st.total ?? 0}</span>`;
      }

      const miniScores = Array.isArray(st.scores) && (st.status === 'graded' || st.status === 'review')
        ? `<div class="st-scores-mini">${qList
            .map((q, i) => `<span class="mini-score">${escapeHtml(q.label)}: <strong>${st.scores[i] ?? 0}</strong></span>`)
            .join('')}</div>`
        : '';

      return `<div class="student-card status-${escapeHtml(st.status)}" data-st-id="${escapeHtml(st.id)}">
        <div class="st-main">
          <div class="st-top">
            <span class="st-no">${escapeHtml(st.studentNo || '-')}</span>
            <span class="st-sec">${escapeHtml(st.section || 'Genel')}</span>
            <span class="st-name">${escapeHtml(st.fullName)}</span>
          </div>
          ${miniScores}
        </div>
        <div class="st-right">
          ${badgeHtml}
          ${st.status === 'pending' ? `<button type="button" class="btn btn-amber btn-xs" data-mark-g="${escapeHtml(st.id)}">G</button>` : ''}
        </div>
      </div>`;
    })
    .join('');

  container.querySelectorAll('.student-card[data-st-id]').forEach((card) => {
    card.addEventListener('click', (e) => {
      if (e.target.closest('[data-mark-g]')) return;
      openManualEditModal(card.dataset.stId);
    });
  });

  container.querySelectorAll('[data-mark-g]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const st = state.students.find((s) => s.id === btn.dataset.markG);
      if (!st) return;
      st.status = 'absent';
      st.scores = null;
      st.total = null;
      await saveStudent(st);
      state.students = await listStudentsByExam(state.activeExam.id);
      renderAll();
      showToast(`${st.studentNo} ${st.fullName} → Girmedi (G) işaretlendi.`, 'info');
    });
  });
}

// ---------------------------------------------------------------------------
// Sekme 3: Analiz & Excel
// ---------------------------------------------------------------------------
function renderAnalytics() {
  const secs = getUniqueSections();
  const sel = $('analyticsSectionSelect');
  sel.innerHTML = [
    `<option value="ALL">Tüm Şubeler</option>`,
    ...secs.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`),
  ].join('');
  sel.value = state.analyticsSection;

  const filtered = state.analyticsSection === 'ALL'
    ? state.students
    : state.students.filter((s) => (s.section || 'Genel') === state.analyticsSection);

  const stats = computeExamAnalytics(state.activeExam, filtered);
  const warnThr = Number(state.activeExam?.outcomeWarnThreshold ?? 50);

  $('analyticsSubtitle').textContent =
    `${state.activeExam.title} • ${state.analyticsSection === 'ALL' ? 'Tüm Şubeler' : state.analyticsSection}`;

  // Excel indirmeden önce okunmamış / 'G' işaretlenmemiş öğrenci uyarısı
  const pendBanner = $('analyticsPendingBanner');
  if (stats.pendingCount > 0 && stats.gradedCount > 0) {
    pendBanner.classList.remove('hidden');
    pendBanner.innerHTML = `
      <span>Dikkat: ${stats.pendingCount} öğrenci henüz okunmadı ve 'G' işaretlenmedi.</span>
      <button type="button" class="btn btn-amber btn-xs" id="btnAnalyticsMarkG">Kalanları 'G' İşaretle</button>
    `;
    $('btnAnalyticsMarkG').addEventListener('click', async () => {
      const targets = filtered.filter((s) => s.status === 'pending');
      if (!confirm(`Henüz okunmayan ${targets.length} öğrenci "Girmedi (G)" olarak işaretlensin mi?`)) return;
      targets.forEach((s) => {
        s.status = 'absent';
        s.scores = null;
        s.total = null;
      });
      await bulkSaveStudents(targets);
      state.students = await listStudentsByExam(state.activeExam.id);
      renderAll();
      showToast(`${targets.length} öğrenci 'G' işaretlendi — rapor hazır!`, 'ok');
    });
  } else {
    pendBanner.classList.add('hidden');
  }

  // KPI Grid
  $('kpiGrid').innerHTML = `
    <div class="kpi-box"><div class="kpi-val">${stats.gradedCount}</div><div class="kpi-lbl">Sınava Giren</div></div>
    <div class="kpi-box"><div class="kpi-val">${stats.absentCount}</div><div class="kpi-lbl">Girmedi (G)</div></div>
    <div class="kpi-box"><div class="kpi-val">${stats.average.toFixed(1)}</div><div class="kpi-lbl">Ortalama</div></div>
    <div class="kpi-box"><div class="kpi-val">%${stats.passRate.toFixed(0)}</div><div class="kpi-lbl">Başarı (≥${state.activeExam.passThreshold})</div></div>
    <div class="kpi-box"><div class="kpi-val">${stats.maxScore} / ${stats.minScore}</div><div class="kpi-lbl">En Yük. / Düşük</div></div>
    <div class="kpi-box"><div class="kpi-val">${stats.stdDev.toFixed(1)}</div><div class="kpi-lbl">Std. Sapma</div></div>
  `;

  // %50 altı kazanım telafi uyarısı
  const remCard = $('remediationCard');
  if (stats.weakQuestions.length > 0) {
    remCard.classList.remove('hidden');
    remCard.innerHTML = `
      <h3 class="card-title" style="color:#9a3412;">Telafi Önerilen Sorular (&lt;%${warnThr} Başarı)</h3>
      <ul style="margin:8px 0 0;padding-left:18px;font-size:13px;color:#7c2d12;">
        ${stats.weakQuestions
          .map(
            (q) => `<li><strong>${escapeHtml(q.label)} (%${q.successRate.toFixed(1)})</strong>${q.outcome ? ` — ${escapeHtml(q.outcome)}` : ''} (Ort: ${q.average.toFixed(1)}/${q.maxScore})</li>`
          )
          .join('')}
      </ul>
    `;
  } else {
    remCard.classList.add('hidden');
  }

  // Soru bazlı grafik
  const qChart = $('questionChartContainer');
  if (stats.gradedCount === 0) {
    qChart.innerHTML = '<div class="empty-state"><p>Soru analizinin oluşması için en az 1 kağıt okutun veya demo verisi yükleyin.</p></div>';
  } else {
    qChart.innerHTML = stats.questionStats
      .map((qs) => {
        const barCls = qs.successRate < warnThr ? 'danger' : (qs.successRate < 70 ? 'warn' : 'ok');
        const widthPct = Math.max(2, Math.min(100, qs.successRate));
        return `<div class="q-bar-item">
          <div class="q-bar-head">
            <div>
              <span class="q-bar-title">${escapeHtml(qs.label)}</span>
              ${qs.outcome ? `<span class="q-bar-outcome"> • ${escapeHtml(qs.outcome)}</span>` : ''}
            </div>
            <strong>%${qs.successRate.toFixed(1)}</strong>
          </div>
          <div class="q-bar-track"><div class="q-bar-fill ${barCls}" style="width:${widthPct.toFixed(1)}%"></div></div>
          <div class="q-bar-meta">
            <span>Ort: ${qs.average.toFixed(2)} / ${qs.maxScore}</span>
            <span>Tam puan: ${qs.fullCount} • Sıfır: ${qs.zeroCount}</span>
          </div>
        </div>`;
      })
      .join('');
  }

  // Not dağılımı
  $('distributionContainer').innerHTML = stats.distribution
    .map((d) => {
      const cls = d.color === 'danger' ? 'danger' : (d.color === 'warn' ? 'warn' : 'ok');
      return `<div class="dist-row">
        <span class="dist-label">${escapeHtml(d.label)}</span>
        <div class="q-bar-track"><div class="q-bar-fill ${cls}" style="width:${Math.min(100, d.percent).toFixed(1)}%"></div></div>
        <span class="dist-count">${d.count} (%${d.percent.toFixed(0)})</span>
      </div>`;
    })
    .join('');

  // Çoklu şube karşılaştırma
  const secCard = $('sectionCompareCard');
  if (stats.sections.length > 1) {
    secCard.classList.remove('hidden');
    $('sectionCompareTable').innerHTML = `
      <table class="mini-table">
        <thead>
          <tr>
            <th>Şube</th><th>Giren</th><th>G</th><th>Ort.</th><th>Başarı</th>
            ${(state.activeExam.questions || []).map((q) => `<th>${escapeHtml(q.label)}</th>`).join('')}
          </tr>
        </thead>
        <tbody>
          ${stats.sections
            .map(
              (s) => `<tr>
                <td class="left"><strong>${escapeHtml(s.section)}</strong></td>
                <td>${s.gradedCount}</td>
                <td>${s.absentCount}</td>
                <td><strong>${s.average.toFixed(1)}</strong></td>
                <td>%${s.passRate.toFixed(0)}</td>
                ${s.questionAverages.map((v) => `<td>${v.toFixed(1)}</td>`).join('')}
              </tr>`
            )
            .join('')}
        </tbody>
      </table>`;
  } else {
    secCard.classList.add('hidden');
  }
}

async function handleExportXlsx() {
  if (state.students.length === 0) {
    showToast('Dışa aktarılacak öğrenci listesi yok.', 'warn');
    return;
  }
  try {
    const bytes = generateMebAnalysisXlsx(state.activeExam, state.students, state.analyticsSection);
    const mimeType = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
    const safeTitle = String(state.activeExam.title || 'Yazili_Analiz')
      .replace(/[\\/:*?"<>|]+/g, '_')
      .replace(/\s+/g, '_')
      .slice(0, 60);
    const secPart = state.analyticsSection === 'ALL' ? 'Tum_Subeler' : state.analyticsSection;
    const filename = `${safeTitle}_${secPart}_Analiz.xlsx`;

    // Android APK içinde yerel Downloads/YaziliPuanAnaliz/ kaydı + Android Paylaş penceresi
    if (isAndroidNativeApp()) {
      const saved = await saveFileNativeAndroid({ bytes, filename, mimeType, share: true });
      showToast(`Kaydedildi: ${saved?.savedPath || filename}`, 'ok', null, 5000);
      return;
    }

    const blob = new Blob([bytes], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`Excel raporu indirildi: ${filename}`, 'ok');
  } catch (err) {
    showToast(`Excel oluşturma hatası: ${err.message}`, 'err');
  }
}

async function handleCopyEokul() {
  const filtered = state.analyticsSection === 'ALL'
    ? state.students
    : state.students.filter((s) => (s.section || 'Genel') === state.analyticsSection);
  if (filtered.length === 0) {
    showToast('Kopyalanacak öğrenci yok.', 'warn');
    return;
  }
  const lines = filtered.map((s) => {
    const val = s.status === 'absent' ? 'G' : (s.status === 'graded' || s.status === 'review' ? String(s.total ?? 0) : '');
    return `${s.studentNo}\t${s.fullName}\t${val}`;
  });
  const text = lines.join('\n');
  try {
    await navigator.clipboard.writeText(text);
    showToast(`${filtered.length} öğrencinin e-Okul not listesi panoya kopyalandı.`, 'ok');
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
    showToast(`${filtered.length} öğrencinin notları kopyalandı.`, 'ok');
  }
}

// ---------------------------------------------------------------------------
// Sekme 4: Sınav Arşivi & Soru Şablonu
// ---------------------------------------------------------------------------
function renderExamsTab() {
  const exam = state.activeExam;
  const archiveEl = $('examArchiveList');
  archiveEl.innerHTML = state.exams
    .map((ex) => {
      const isAct = ex.id === exam.id;
      return `<div class="exam-item ${isAct ? 'active' : ''}">
        <div class="exam-item-main" data-select-exam="${escapeHtml(ex.id)}">
          <div class="exam-item-title">${isAct ? '● ' : ''}${escapeHtml(ex.title)}</div>
          <div class="exam-item-meta">${escapeHtml(ex.subject || 'Ders')} • ${(ex.questions || []).length} Soru • ${escapeHtml(ex.examDate || '')}</div>
        </div>
        ${state.exams.length > 1 ? `<button type="button" class="btn btn-danger-outline btn-xs" data-del-exam="${escapeHtml(ex.id)}">Sil</button>` : ''}
      </div>`;
    })
    .join('');

  archiveEl.querySelectorAll('[data-select-exam]').forEach((el) => {
    el.addEventListener('click', async () => {
      state.settings.activeExamId = el.dataset.selectExam;
      persistSettings();
      await reloadActiveExamData();
      showToast(`Aktif sınav değiştirildi: ${state.activeExam.title}`, 'info');
    });
  });

  archiveEl.querySelectorAll('[data-del-exam]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = state.exams.find((e) => e.id === btn.dataset.delExam);
      if (!target) return;
      if (!confirm(`"${target.title}" sınavını ve tüm öğrenci puanlarını silmek istediğinize emin misiniz?`)) return;
      await deleteExam(target.id);
      if (state.settings.activeExamId === target.id) state.settings.activeExamId = '';
      await reloadActiveExamData();
      showToast('Sınav silindi.', 'info');
    });
  });

  // Form alanlarını doldur
  $('examTitleInput').value = exam.title || '';
  $('examSchoolInput').value = exam.schoolName || '';
  $('examSubjectInput').value = exam.subject || '';
  $('examYearInput').value = exam.academicYear || '';
  $('examTermInput').value = exam.termLabel || '';
  $('examTeacherInput').value = exam.teacherName || '';
  $('examDateInput').value = exam.examDate || '';
  $('examPassInput').value = String(exam.passThreshold ?? 50);
  $('examWarnInput').value = String(exam.outcomeWarnThreshold ?? 50);

  $('questionCountSelect').value = String((exam.questions || []).length);
  renderQuestionTemplateEditor(exam.questions || []);

  // Yüklü şubeler özeti
  const secs = getUniqueSections();
  const secBox = $('examSectionsSummary');
  if (secs.length === 0) {
    secBox.innerHTML = '<div class="tiny-muted">Bu sınava henüz şube/öğrenci listesi yüklenmedi.</div>';
  } else {
    secBox.innerHTML = secs
      .map((sec) => {
        const list = state.students.filter((s) => (s.section || 'Genel') === sec);
        const graded = list.filter((s) => s.status === 'graded' || s.status === 'review').length;
        return `<div class="sec-row">
          <span><strong>${escapeHtml(sec)}</strong> — ${list.length} öğrenci (${graded} okundu)</span>
          <button type="button" class="btn btn-danger-outline btn-xs" data-del-sec="${escapeHtml(sec)}">Şubeyi Sil</button>
        </div>`;
      })
      .join('');
    secBox.querySelectorAll('[data-del-sec]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const sec = btn.dataset.delSec;
        if (!confirm(`${sec} şubesindeki tüm öğrencileri ve puanları bu sınavdan silmek istiyor musunuz?`)) return;
        await deleteSectionStudents(state.activeExam.id, sec);
        await reloadActiveExamData();
        showToast(`${sec} şubesi silindi.`, 'info');
      });
    });
  }
}

function renderQuestionTemplateEditor(questions) {
  const wrap = $('questionTemplateRows');
  wrap.innerHTML = questions
    .map(
      (q, i) => `<div class="q-template-row" data-qrow="${i}">
        <span class="q-tag">S${i + 1}</span>
        <input type="number" class="text-input q-max-input" min="1" max="100" value="${q.maxScore}" aria-label="S${i + 1} max puan" />
        <input type="text" class="text-input q-out-input" value="${escapeHtml(q.outcome || '')}" placeholder="Kazanım / Konu (opsiyonel)" />
      </div>`
    )
    .join('');

  wrap.querySelectorAll('.q-max-input').forEach((inp) => {
    inp.addEventListener('input', updateTemplateTotalBadge);
  });
  updateTemplateTotalBadge();
}

function readQuestionTemplateFromDOM() {
  const rows = document.querySelectorAll('#questionTemplateRows .q-template-row');
  return Array.from(rows).map((row, idx) => ({
    key: `S${idx + 1}`,
    label: `S${idx + 1}`,
    maxScore: Math.max(1, parseInt(row.querySelector('.q-max-input').value, 10) || 10),
    outcome: row.querySelector('.q-out-input').value.trim(),
  }));
}

function updateTemplateTotalBadge() {
  const qs = readQuestionTemplateFromDOM();
  const sum = qs.reduce((a, q) => a + q.maxScore, 0);
  const badge = $('templateTotalBadge');
  badge.textContent = sum === 100 ? `Toplam: 100 puan ✓` : `Toplam: ${sum} puan (100'den farklı)`;
  badge.style.color = sum === 100 ? '#166534' : '#b45309';
}

async function handleSaveExamMeta() {
  const exam = state.activeExam;
  exam.title = $('examTitleInput').value.trim() || 'Adsız Yazılı';
  exam.schoolName = $('examSchoolInput').value.trim();
  exam.subject = $('examSubjectInput').value.trim();
  exam.academicYear = $('examYearInput').value.trim();
  exam.termLabel = $('examTermInput').value.trim();
  exam.teacherName = $('examTeacherInput').value.trim();
  exam.examDate = $('examDateInput').value;
  exam.passThreshold = Math.max(1, Math.min(100, parseInt($('examPassInput').value, 10) || 50));
  exam.outcomeWarnThreshold = Math.max(10, Math.min(90, parseInt($('examWarnInput').value, 10) || 50));
  exam.questions = readQuestionTemplateFromDOM();

  await saveExam(exam);

  // Soru sayısı değiştiyse mevcut puan dizilerini güvenli uzunluğa uyarla
  const qLen = exam.questions.length;
  const changed = [];
  for (const st of state.students) {
    if (Array.isArray(st.scores) && st.scores.length !== qLen) {
      const next = new Array(qLen).fill(0);
      for (let i = 0; i < Math.min(qLen, st.scores.length); i++) next[i] = st.scores[i];
      st.scores = next;
      st.total = next.reduce((a, b) => a + b, 0);
      changed.push(st);
    }
  }
  if (changed.length > 0) await bulkSaveStudents(changed);

  await reloadActiveExamData();
  showToast('Sınav bilgileri ve soru şablonu kaydedildi.', 'ok');
}

// ---------------------------------------------------------------------------
// Modal 3: Excel İçe Aktarma Önizleme
// ---------------------------------------------------------------------------
function triggerExcelUpload() {
  $('inputExcelFile').value = '';
  $('inputExcelFile').click();
}

async function handleExcelFileSelected(file) {
  if (!file) return;
  try {
    const sheets = await readSpreadsheetFile(file);
    if (!sheets || sheets.length === 0) {
      showToast('Dosyada okunabilir veri bulunamadı.', 'err');
      return;
    }
    state.importContext = {
      fileName: file.name,
      sheets,
      sheetIndex: 0,
      detected: null,
    };
    $('importFileName').textContent = file.name;
    const sheetSel = $('importSheetSelect');
    sheetSel.innerHTML = sheets.map((s, i) => `<option value="${i}">${escapeHtml(s.name)} (${s.rows.length} satır)</option>`).join('');
    $('importSheetWrap').classList.toggle('hidden', sheets.length <= 1);
    $('importReplaceCheck').checked = false;

    loadImportSheet(0);
    $('importModal').classList.remove('hidden');
  } catch (err) {
    showToast(err.message || 'Excel dosyası okunamadı.', 'err', null, 5500);
  }
}

function loadImportSheet(sheetIdx) {
  const ctx = state.importContext;
  if (!ctx) return;
  ctx.sheetIndex = sheetIdx;
  const sheet = ctx.sheets[sheetIdx];
  const det = detectColumnsAndHeader(sheet.rows);
  ctx.detected = det;
  ctx.headerRowIndex = det.headerRowIndex;

  // Başlık Satırı seçici (ilk 20 satır + "Başlık Yok")
  const hdrSel = $('importHeaderRowSelect');
  const hdrOpts = ['<option value="-1">Başlık Satırı Yok (1. satırdan itibaren veri)</option>'];
  const maxScan = Math.min(sheet.rows.length, 20);
  for (let r = 0; r < maxScan; r++) {
    const snippet = (sheet.rows[r] || [])
      .map((c) => String(c ?? '').trim())
      .filter(Boolean)
      .slice(0, 5)
      .join(' | ');
    const shortSnip = snippet.length > 52 ? `${snippet.slice(0, 50)}…` : (snippet || '(boş satır)');
    hdrOpts.push(`<option value="${r}">${r + 1}. Satır: ${escapeHtml(shortSnip)}</option>`);
  }
  hdrSel.innerHTML = hdrOpts.join('');
  hdrSel.value = String(det.headerRowIndex);

  $('importDefaultSection').value = det.detectedSection || sheet.name.slice(0, 12) || '9-A';
  applyImportHeaderRow(det.headerRowIndex, det.mapping);
}

function applyImportHeaderRow(headerRowIndex, explicitMapping = null) {
  const ctx = state.importContext;
  if (!ctx) return;
  const sheet = ctx.sheets[ctx.sheetIndex];
  ctx.headerRowIndex = headerRowIndex;

  const meta = buildColumnMetadata(sheet.rows, headerRowIndex);
  ctx.columns = meta.columns;
  ctx.dataRows = meta.dataRows;

  // Tüm sütunları A, B, C... harfleri ve ilk veri örneğiyle açılır listeye doldur
  const opts = [
    '<option value="-1">— Kullanma —</option>',
    ...meta.columns.map((col) => `<option value="${col.index}">${escapeHtml(col.optionLabel)}</option>`),
  ].join('');

  const prevMapping = explicitMapping || (() => {
    if (headerRowIndex >= 0) {
      const guessed = guessMappingForHeaderRow(sheet.rows, headerRowIndex);
      if (guessed.score >= 3) return guessed.mapping;
    }
    return getCurrentImportMapping();
  })();

  const clampIdx = (val) => (Number.isInteger(val) && val >= 0 && val < meta.maxCols ? val : -1);

  $('mapColNo').innerHTML = opts;
  $('mapColFull').innerHTML = opts;
  $('mapColFirst').innerHTML = opts;
  $('mapColLast').innerHTML = opts;
  $('mapColSection').innerHTML = opts;

  $('mapColNo').value = String(clampIdx(prevMapping.no));
  $('mapColFull').value = String(clampIdx(prevMapping.fullName));
  $('mapColFirst').value = String(clampIdx(prevMapping.firstName));
  $('mapColLast').value = String(clampIdx(prevMapping.lastName));
  $('mapColSection').value = String(clampIdx(prevMapping.section));

  refreshImportPreview();
}

function getCurrentImportMapping() {
  return {
    no: parseInt($('mapColNo').value, 10),
    fullName: parseInt($('mapColFull').value, 10),
    firstName: parseInt($('mapColFirst').value, 10),
    lastName: parseInt($('mapColLast').value, 10),
    section: parseInt($('mapColSection').value, 10),
  };
}

function renderRawImportTable(rows, headerRowIndex, mapping, columns) {
  const box = $('importRawTable');
  if (!Array.isArray(rows) || rows.length === 0 || !Array.isArray(columns) || columns.length === 0) {
    box.innerHTML = '<div class="tiny-muted">Ham tablo verisi yok.</div>';
    return;
  }

  const badgeForCol = (idx) => {
    const badges = [];
    if (mapping.no === idx) badges.push('No');
    if (mapping.fullName === idx) badges.push('Ad Soyad');
    if (mapping.firstName === idx) badges.push('Ad');
    if (mapping.lastName === idx) badges.push('Soyad');
    if (mapping.section === idx) badges.push('Şube');
    return badges.map((b) => `<span class="col-badge">${b}</span>`).join('');
  };

  const previewRows = rows.slice(0, 8);
  box.innerHTML = `
    <table class="mini-table">
      <thead>
        <tr>
          <th>#</th>
          ${columns.map((c) => `<th>${escapeHtml(c.letter)}${badgeForCol(c.index)}</th>`).join('')}
        </tr>
      </thead>
      <tbody>
        ${previewRows
          .map((row, rIdx) => {
            const cls = rIdx === headerRowIndex ? ' class="raw-header-row"' : '';
            return `<tr${cls}>
              <td>${rIdx + 1}</td>
              ${columns.map((c) => `<td class="left">${escapeHtml(String((row || [])[c.index] ?? '').slice(0, 28))}</td>`).join('')}
            </tr>`;
          })
          .join('')}
      </tbody>
    </table>`;
}

function refreshImportPreview() {
  const ctx = state.importContext;
  if (!ctx || !ctx.dataRows) return;
  const sheet = ctx.sheets[ctx.sheetIndex];
  const mapping = getCurrentImportMapping();
  const defSec = $('importDefaultSection').value.trim() || 'Genel';
  const students = extractStudentsFromMapping(ctx.dataRows, mapping, defSec);
  ctx.parsedStudents = students;

  renderRawImportTable(sheet.rows, ctx.headerRowIndex, mapping, ctx.columns);

  $('importPreviewCount').textContent = `Bulunan Öğrenci: ${students.length} (ilk 6 satır önizlemesi)`;
  $('btnConfirmImport').disabled = students.length === 0;
  $('btnConfirmImport').textContent = `${students.length} Öğrenciyi İçe Aktar`;

  if (students.length === 0) {
    $('importPreviewTable').innerHTML =
      '<div class="tiny-muted">Öğrenci satırı çıkmadı. Yukarıdan "Başlık Satırı"nı ve Ad/Soyad sütununu kontrol edin (aşağıdaki Ham Excel Sütunlarından A, B, C harflerine bakabilirsiniz).</div>';
    return;
  }

  $('importPreviewTable').innerHTML = `
    <table class="mini-table">
      <thead><tr><th>Okul No</th><th>Adı Soyadı</th><th>Şube</th></tr></thead>
      <tbody>
        ${students
          .slice(0, 6)
          .map((s) => `<tr><td>${escapeHtml(s.studentNo || '-')}</td><td class="left">${escapeHtml(s.fullName)}</td><td>${escapeHtml(s.section)}</td></tr>`)
          .join('')}
      </tbody>
    </table>`;
}

async function confirmExcelImport() {
  const ctx = state.importContext;
  if (!ctx || !ctx.parsedStudents || ctx.parsedStudents.length === 0) return;
  const replaceMode = $('importReplaceCheck').checked;
  const res = await upsertStudentRoster(state.activeExam.id, ctx.parsedStudents, replaceMode);
  $('importModal').classList.add('hidden');
  state.importContext = null;
  await reloadActiveExamData();
  showToast(`Liste yüklendi: ${res.added} eklendi, ${res.updated} güncellendi.`, 'ok');
}

// ---------------------------------------------------------------------------
// Modal 4: Ayarlar & Gemini API + JSON Yedek
// ---------------------------------------------------------------------------
function populateModelSelect(models, selectedId) {
  const list = Array.isArray(models) && models.length > 0 ? models : GEMINI_MODELS;
  const sel = $('selectGeminiModel');
  const opts = list.map((m) => `<option value="${escapeHtml(m.id)}">${escapeHtml(m.label)}</option>`);
  const want = selectedId || list[0].id;
  if (!list.some((m) => m.id === want)) {
    opts.unshift(`<option value="${escapeHtml(want)}">${escapeHtml(want)}</option>`);
  }
  sel.innerHTML = opts.join('');
  sel.value = want;
}

function openSettingsModal() {
  const savedEngine = state.settings.ocrEngine === 'mac_vision' ? 'local_only' : (state.settings.ocrEngine || 'gemini');
  $('selectOcrEngine').value = savedEngine;
  const mvBadge = $('macVisionStatusBadge');
  if (state.localOcrAvailable) {
    mvBadge.textContent = `Yerel yedek algılandı: ${state.localOcrLabel}. En yüksek el yazısı doğruluğu için Gemini Vision önerilir.`;
    mvBadge.style.color = '#475569';
  } else {
    mvBadge.textContent = 'Google AI Studio ücretsiz API anahtarı (AIza...) ile en yüksek el yazısı doğruluğunu alırsınız.';
    mvBadge.style.color = '#64748b';
  }

  populateModelSelect(state.settings.cachedModels, state.settings.model || 'gemini-2.5-flash');

  $('inputApiKey').value = state.settings.apiKey || '';
  $('inputApiKey').type = 'password';
  $('btnToggleKeyVis').textContent = 'Göster';
  $('geminiTestResult').textContent = '';

  $('setAutoSave').checked = state.settings.autoSave;
  $('setPrivacyNoNames').checked = Boolean(state.settings.privacyNoNames);
  $('setRosterHint').checked = state.settings.rosterHint;
  $('setContrast').checked = state.settings.enhanceContrast;
  $('setSaveThumb').checked = state.settings.saveThumbnail;
  $('setSound').checked = state.settings.sound;
  $('setHaptic').checked = state.settings.haptic;

  $('settingsModal').classList.remove('hidden');
}

function saveSettingsFromModal() {
  const newKey = $('inputApiKey').value.trim();
  if (newKey !== state.settings.apiKey) {
    state.settings.apiProvider = detectProviderFromKey(newKey);
    state.settings.cachedModels = [];
  }
  state.settings.ocrEngine = $('selectOcrEngine').value || 'gemini';
  state.settings.apiKey = newKey;
  state.settings.model = $('selectGeminiModel').value;
  state.settings.autoSave = $('setAutoSave').checked;
  state.settings.privacyNoNames = $('setPrivacyNoNames').checked;
  state.settings.rosterHint = $('setRosterHint').checked;
  state.settings.enhanceContrast = $('setContrast').checked;
  state.settings.saveThumbnail = $('setSaveThumb').checked;
  state.settings.sound = $('setSound').checked;
  state.settings.haptic = $('setHaptic').checked;
  persistSettings();
  $('settingsModal').classList.add('hidden');
  renderScanControls();
  showToast('Ayarlar kaydedildi.', 'ok');
}

async function handleRefreshModels() {
  const key = $('inputApiKey').value.trim();
  const out = $('geminiTestResult');
  out.textContent = 'Aktif ücretsiz Vision modelleri çekiliyor...';
  out.style.color = '#64748b';
  try {
    const fetched = await fetchAvailableGeminiModels(key);
    const models = fetched?.models || [];
    if (models.length === 0) {
      out.textContent = 'Bu API anahtarında kullanılabilir Vision modeli bulunamadı.';
      out.style.color = '#991b1b';
      return;
    }
    state.settings.cachedModels = models;
    if (fetched.provider) state.settings.apiProvider = fetched.provider;
    const current = $('selectGeminiModel').value;
    const chosen = models.some((m) => m.id === current) ? current : models[0].id;
    populateModelSelect(models, chosen);
    state.settings.model = chosen;
    persistSettings();
    const provMap = {
      openrouter: 'OpenRouter (Ücretsiz Vision)',
      nvidia_nim: 'NVIDIA NIM (Ücretsiz • 40/dk)',
      vertex_express: 'Vertex AI Express (AQ.)',
      ai_studio: 'Google AI Studio',
    };
    const provLbl = provMap[fetched.provider] || 'Vision API';
    out.textContent = `${provLbl}: ${models.length} model yüklendi. Seçili: ${chosen}`;
    out.style.color = '#166534';
  } catch (err) {
    out.textContent = err.message || 'Modeller alınamadı.';
    out.style.color = '#991b1b';
  }
}

async function handleTestGemini() {
  const key = $('inputApiKey').value.trim();
  const model = $('selectGeminiModel').value;
  const out = $('geminiTestResult');
  out.textContent = 'Gerçek yapay zekâ yanıtı ve anahtar türü (OpenRouter / NVIDIA / Google) test ediliyor...';
  out.style.color = '#64748b';
  const res = await testGeminiConnection(key, model);
  if (Array.isArray(res.models) && res.models.length > 0) {
    state.settings.cachedModels = res.models;
    populateModelSelect(res.models, res.resolvedModel || res.models[0].id);
  }
  if (res.ok && res.resolvedModel) {
    state.settings.apiKey = key;
    state.settings.model = res.resolvedModel;
    if (res.resolvedProvider) state.settings.apiProvider = res.resolvedProvider;
    persistSettings();
    renderScanControls();
  }
  out.textContent = res.message;
  out.style.color = res.ok ? '#166534' : '#991b1b';
}

async function handleExportBackup() {
  const data = await exportFullBackup();
  const jsonText = JSON.stringify(data, null, 2);
  const filename = `YaziliPuanAnaliz_Yedek_${new Date().toISOString().slice(0, 10)}.json`;
  if (isAndroidNativeApp()) {
    const bytes = new TextEncoder().encode(jsonText);
    const saved = await saveFileNativeAndroid({ bytes, filename, mimeType: 'application/json', share: true });
    showToast(`Yedek kaydedildi: ${saved?.savedPath || filename}`, 'ok', null, 4500);
    return;
  }
  const blob = new Blob([jsonText], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('JSON yedeği indirildi.', 'ok');
}

async function handleImportBackupFile(file) {
  if (!file) return;
  try {
    const txt = await file.text();
    const obj = JSON.parse(txt);
    const res = await importFullBackup(obj, true);
    await reloadActiveExamData();
    showToast(`Yedek geri yüklendi: ${res.exams} sınav, ${res.students} öğrenci.`, 'ok');
  } catch (err) {
    showToast(`Yedek yüklenemedi: ${err.message}`, 'err');
  }
}

async function handleSeedDemo() {
  const demo = await seedDemoExam();
  state.settings.activeExamId = demo.id;
  persistSettings();
  await reloadActiveExamData();
  showToast('Demo sınav ve 2 şubelik örnek puanlar yüklendi!', 'ok');
  switchTab('analytics');
}

// ---------------------------------------------------------------------------
// Olay Bağlayıcılar ve Başlatma
// ---------------------------------------------------------------------------
function bindEvents() {
  // Alt sekmeler
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Üst çubuk
  $('btnOpenSettings').addEventListener('click', openSettingsModal);
  $('topbarProgress').addEventListener('click', () => {
    state.listStatusFilter = 'pending';
    $('studentStatusFilter').value = 'pending';
    switchTab('list');
  });
  $('btnInstallPwa').addEventListener('click', async () => {
    if (!state.deferredInstallPrompt) return;
    state.deferredInstallPrompt.prompt();
    await state.deferredInstallPrompt.userChoice;
    state.deferredInstallPrompt = null;
    $('btnInstallPwa').classList.add('hidden');
  });

  // Kamera kontrolleri
  $('scanSectionSelect').addEventListener('change', (e) => {
    state.scanSection = e.target.value;
  });
  $('btnModeInstant').addEventListener('click', () => {
    state.scanMode = 'instant';
    renderScanControls();
  });
  $('btnModeQueue').addEventListener('click', () => {
    state.scanMode = 'queue';
    renderScanControls();
  });
  $('btnShutter').addEventListener('click', handleShutterClick);
  $('btnTorch').addEventListener('click', toggleTorch);
  $('btnOpenQueue').addEventListener('click', openQueueModal);
  $('btnGalleryPick').addEventListener('click', () => {
    $('inputGalleryFiles').value = '';
    $('inputGalleryFiles').click();
  });
  $('btnFallbackGallery').addEventListener('click', () => {
    $('inputGalleryFiles').value = '';
    $('inputGalleryFiles').click();
  });
  $('btnNativeCamera').addEventListener('click', () => {
    $('inputNativeCamera').value = '';
    $('inputNativeCamera').click();
  });
  $('btnRetryLiveCamera').addEventListener('click', () => {
    stopCamera();
    startCamera();
  });
  $('inputGalleryFiles').addEventListener('change', (e) => handleGalleryFiles(e.target.files));
  $('inputNativeCamera').addEventListener('change', (e) => handleGalleryFiles(e.target.files));

  // Liste sekmesi
  $('btnImportExcelList').addEventListener('click', triggerExcelUpload);
  $('btnImportExcelExams').addEventListener('click', triggerExcelUpload);
  $('inputExcelFile').addEventListener('change', (e) => handleExcelFileSelected(e.target.files[0]));
  $('studentSearchInput').addEventListener('input', (e) => {
    state.listSearch = e.target.value;
    renderStudentList();
  });
  $('studentStatusFilter').addEventListener('change', (e) => {
    state.listStatusFilter = e.target.value;
    renderStudentList();
  });
  $('btnMarkRemainingAbsent').addEventListener('click', async () => {
    const targets = state.students.filter(
      (s) => s.status === 'pending' && (state.listSection === 'ALL' || (s.section || 'Genel') === state.listSection)
    );
    if (targets.length === 0) return;
    if (!confirm(`Henüz okunmayan ${targets.length} öğrenci "Girmedi (G)" olarak işaretlensin mi?`)) return;
    targets.forEach((s) => {
      s.status = 'absent';
      s.scores = null;
      s.total = null;
    });
    await bulkSaveStudents(targets);
    state.students = await listStudentsByExam(state.activeExam.id);
    renderAll();
    showToast(`${targets.length} öğrenci 'G' olarak işaretlendi.`, 'ok');
  });

  // Tek öğrenci ekleme modalı
  $('btnAddSingleStudent').addEventListener('click', () => {
    $('newStNo').value = '';
    $('newStName').value = '';
    $('newStSection').value = state.listSection !== 'ALL' ? state.listSection : (getUniqueSections()[0] || '9-A');
    $('addStudentModal').classList.remove('hidden');
  });
  $('btnCloseAddStudent').addEventListener('click', () => $('addStudentModal').classList.add('hidden'));
  $('btnCancelAddStudent').addEventListener('click', () => $('addStudentModal').classList.add('hidden'));
  $('btnSaveNewStudent').addEventListener('click', async () => {
    const no = $('newStNo').value.trim();
    const name = $('newStName').value.trim();
    const sec = $('newStSection').value.trim() || 'Genel';
    if (!name) {
      showToast('Adı Soyadı alanı zorunludur.', 'warn');
      return;
    }
    await saveStudent({
      id: uid('st'),
      examId: state.activeExam.id,
      studentNo: no,
      fullName: name,
      section: sec,
      status: 'pending',
      scores: null,
      total: null,
      writtenTotal: null,
      ocrMeta: null,
      thumbnail: null,
    });
    $('addStudentModal').classList.add('hidden');
    state.students = await listStudentsByExam(state.activeExam.id);
    renderAll();
    showToast(`${no} ${name} eklendi.`, 'ok');
  });

  // Analiz sekmesi
  $('analyticsSectionSelect').addEventListener('change', (e) => {
    state.analyticsSection = e.target.value;
    renderAnalytics();
  });
  $('btnExportXlsx').addEventListener('click', handleExportXlsx);
  $('btnCopyEokul').addEventListener('click', handleCopyEokul);
  $('btnPrintSummary').addEventListener('click', () => window.print());

  // Sınavlar sekmesi
  $('btnCreateExam').addEventListener('click', async () => {
    const title = prompt('Yeni sınav adı:', '9. Sınıf Fizik 1. Dönem 2. Yazılı');
    if (!title || !title.trim()) return;
    const next = createExamObject({
      title: title.trim(),
      schoolName: state.activeExam?.schoolName || '',
      subject: state.activeExam?.subject || 'Fizik',
      academicYear: state.activeExam?.academicYear || '2026-2027',
      teacherName: state.activeExam?.teacherName || '',
      questionCount: 6,
    });
    await saveExam(next);
    state.settings.activeExamId = next.id;
    persistSettings();
    await reloadActiveExamData();
    showToast(`Yeni sınav oluşturuldu: ${next.title}`, 'ok');
  });
  $('btnSeedDemo').addEventListener('click', handleSeedDemo);
  $('questionCountSelect').addEventListener('change', (e) => {
    const count = parseInt(e.target.value, 10) || 6;
    const current = readQuestionTemplateFromDOM();
    const fresh = buildDefaultQuestions(count);
    for (let i = 0; i < Math.min(current.length, fresh.length); i++) {
      if (current[i].outcome) fresh[i].outcome = current[i].outcome;
    }
    renderQuestionTemplateEditor(fresh);
  });
  document.querySelectorAll('.preset-row [data-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.preset;
      let qs;
      if (p === '5-20') qs = buildDefaultQuestions(5);
      else if (p === '8-100') qs = buildDefaultQuestions(8);
      else if (p === '10-10') qs = buildDefaultQuestions(10);
      else qs = buildDefaultQuestions(6);
      $('questionCountSelect').value = String(qs.length);
      renderQuestionTemplateEditor(qs);
    });
  });
  $('btnSaveExamMeta').addEventListener('click', handleSaveExamMeta);

  // Onay/Düzeltme modalı
  $('btnCloseReview').addEventListener('click', closeReviewModal);
  $('reviewImageWrap').addEventListener('click', () => {
    $('reviewImageWrap').classList.toggle('zoomed');
  });
  $('btnReviewCancel').addEventListener('click', closeReviewModal);
  $('btnReviewSave').addEventListener('click', saveReviewModal);
  $('btnToggleStudentPicker').addEventListener('click', () => {
    const p = $('reviewStudentPicker');
    p.classList.toggle('hidden');
    if (!p.classList.contains('hidden')) {
      renderStudentPickerResults($('reviewStudentSearch').value);
      $('reviewStudentSearch').focus();
    }
  });
  $('reviewStudentSearch').addEventListener('input', (e) => renderStudentPickerResults(e.target.value));
  $('btnReviewAbsent').addEventListener('click', async () => {
    const ctx = state.reviewContext;
    if (!ctx) return;
    const st = state.students.find((s) => s.id === ctx.selectedStudentId);
    if (!st) return;
    st.status = 'absent';
    st.scores = null;
    st.total = null;
    await saveStudent(st);
    state.students = await listStudentsByExam(state.activeExam.id);
    renderAll();
    showToast(`${st.studentNo} ${st.fullName} → Girmedi (G)`, 'info');
    closeReviewModal();
  });
  $('btnReviewClear').addEventListener('click', async () => {
    const ctx = state.reviewContext;
    if (!ctx) return;
    const st = state.students.find((s) => s.id === ctx.selectedStudentId);
    if (!st) return;
    st.status = 'pending';
    st.scores = null;
    st.total = null;
    st.writtenTotal = null;
    await saveStudent(st);
    state.students = await listStudentsByExam(state.activeExam.id);
    renderAll();
    showToast('Öğrenci puanı sıfırlandı.', 'info');
    closeReviewModal();
  });

  // Kuyruk modalı
  $('btnCloseQueue').addEventListener('click', closeQueueModal);
  $('queueUseCollage').addEventListener('change', renderQueueModalList);
  $('btnProcessQueue').addEventListener('click', processOfflineQueue);
  $('btnStopQueue').addEventListener('click', () => {
    if (state.queueAbortController) {
      state.queueAbortController.abort();
      showToast('Toplu okuma durduruluyor...', 'info');
    }
  });
  $('btnClearQueue').addEventListener('click', async () => {
    if (state.queue.length === 0) return;
    if (!confirm(`Kuyruktaki ${state.queue.length} fotoğraf silinsin mi?`)) return;
    await clearQueueByExam(state.activeExam.id);
    state.queue = [];
    renderScanControls();
    renderQueueModalList();
    showToast('Kuyruk temizlendi.', 'info');
  });

  // Excel içe aktarma modalı
  $('btnCloseImport').addEventListener('click', () => $('importModal').classList.add('hidden'));
  $('btnCancelImport').addEventListener('click', () => $('importModal').classList.add('hidden'));
  $('importSheetSelect').addEventListener('change', (e) => loadImportSheet(parseInt(e.target.value, 10) || 0));
  $('importHeaderRowSelect').addEventListener('change', (e) => {
    applyImportHeaderRow(parseInt(e.target.value, 10));
  });
  $('mapColFull').addEventListener('change', () => {
    if (parseInt($('mapColFull').value, 10) >= 0) {
      $('mapColFirst').value = '-1';
      $('mapColLast').value = '-1';
    }
    refreshImportPreview();
  });
  ['mapColFirst', 'mapColLast'].forEach((id) => {
    $(id).addEventListener('change', () => {
      if (parseInt($(id).value, 10) >= 0) {
        $('mapColFull').value = '-1';
      }
      refreshImportPreview();
    });
  });
  ['mapColNo', 'mapColSection'].forEach((id) => {
    $(id).addEventListener('change', refreshImportPreview);
  });
  $('importDefaultSection').addEventListener('input', refreshImportPreview);
  $('btnConfirmImport').addEventListener('click', confirmExcelImport);

  // Ayarlar modalı
  $('btnCloseSettings').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
  $('btnSaveSettings').addEventListener('click', saveSettingsFromModal);
  $('btnToggleKeyVis').addEventListener('click', () => {
    const inp = $('inputApiKey');
    const isPass = inp.type === 'password';
    inp.type = isPass ? 'text' : 'password';
    $('btnToggleKeyVis').textContent = isPass ? 'Gizle' : 'Göster';
  });
  $('btnRefreshModels').addEventListener('click', handleRefreshModels);
  $('btnTestGemini').addEventListener('click', handleTestGemini);
  $('btnExportBackup').addEventListener('click', handleExportBackup);
  $('btnImportBackup').addEventListener('click', () => {
    $('inputBackupFile').value = '';
    $('inputBackupFile').click();
  });
  $('inputBackupFile').addEventListener('change', (e) => handleImportBackupFile(e.target.files[0]));

  // Çevrimiçi / çevrimdışı dinleyici
  window.addEventListener('online', () => {
    renderTopbar();
    renderScanControls();
    if (state.queue.length > 0) {
      showToast(`İnternet bağlandı! Kuyrukta ${state.queue.length} kağıt bekliyor.`, 'ok', {
        label: 'Hemen Oku',
        onClick: () => {
          openQueueModal();
          processOfflineQueue();
        },
      }, 6000);
    }
  });
  window.addEventListener('offline', () => {
    renderTopbar();
    renderScanControls();
    if (state.localOcrAvailable) {
      showToast(`İnternet kesildi — ${getActiveEngineLabel(state.localOcrEngine)} ile çevrimdışı okumaya devam edebilirsiniz.`, 'ok');
    } else {
      showToast('İnternet kesildi — çekimler çevrimdışı kuyruğa alınacak.', 'warn');
    }
  });

  // PWA kurulum istemi
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    state.deferredInstallPrompt = e;
    $('btnInstallPwa').classList.remove('hidden');
  });
}

async function init() {
  loadSettings();
  bindEvents();

  // Cihaz içi çevrimdışı OCR algıla (Android APK'da ML Kit, Mac'te Apple Vision)
  const localSt = await checkLocalOcrStatus();
  state.localOcrAvailable = localSt.available;
  state.localOcrEngine = localSt.engine;
  state.localOcrLabel = localSt.label;

  await reloadActiveExamData();

  // Android yerel APK içinde Service Worker gerekmez (varlıklar APK içinde yerel sunulur)
  if (!isAndroidNativeApp() && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }

  // Açılışta kamera sekmesi aktif
  startCamera();
}

init();
