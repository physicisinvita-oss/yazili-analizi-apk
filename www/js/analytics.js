/**
 * MEB Yazılı Sınav Soru / Kazanım / Şube Analiz Hesaplama Motoru.
 * Sınava girmeyen ('absent' / G) ve henüz okunmayan ('pending') öğrenciler
 * ortalama ve soru başarı yüzdesi hesaplarına dahil edilmez.
 */

export function computeExamAnalytics(exam, students) {
  const questions = Array.isArray(exam?.questions) ? exam.questions : [];
  const list = Array.isArray(students) ? students : [];
  const passThr = Number(exam?.passThreshold ?? 50);
  const warnThr = Number(exam?.outcomeWarnThreshold ?? 50);
  const maxPossible = questions.reduce((sum, q) => sum + (Number(q.maxScore) || 0), 0);

  const graded = list.filter((s) => s.status === 'graded' || s.status === 'review');
  const absent = list.filter((s) => s.status === 'absent');
  const pending = list.filter((s) => s.status === 'pending');
  const reviewCount = list.filter((s) => s.status === 'review').length;

  const totals = graded.map((s) => {
    if (Array.isArray(s.scores)) {
      return s.scores.reduce((a, b) => a + (Number(b) || 0), 0);
    }
    return Number(s.total) || 0;
  });

  const gradedCount = graded.length;
  const sumTotals = totals.reduce((a, b) => a + b, 0);
  const average = gradedCount > 0 ? sumTotals / gradedCount : 0;
  const maxScore = gradedCount > 0 ? Math.max(...totals) : 0;
  const minScore = gradedCount > 0 ? Math.min(...totals) : 0;

  let stdDev = 0;
  if (gradedCount > 0) {
    const variance = totals.reduce((acc, v) => acc + Math.pow(v - average, 2), 0) / gradedCount;
    stdDev = Math.sqrt(variance);
  }

  const passCount = totals.filter((t) => t >= passThr).length;
  const failCount = gradedCount - passCount;
  const passRate = gradedCount > 0 ? (passCount / gradedCount) * 100 : 0;

  // Soru bazlı analiz
  const questionStats = questions.map((q, qi) => {
    const maxQ = Number(q.maxScore) || 0;
    const vals = graded.map((s) => (Array.isArray(s.scores) ? Number(s.scores[qi] ?? 0) : 0));
    const qSum = vals.reduce((a, b) => a + b, 0);
    const qAvg = gradedCount > 0 ? qSum / gradedCount : 0;
    const successRate = maxQ > 0 && gradedCount > 0 ? (qAvg / maxQ) * 100 : 0;
    const fullCount = vals.filter((v) => v >= maxQ && maxQ > 0).length;
    const zeroCount = vals.filter((v) => v === 0).length;
    const qMax = gradedCount > 0 ? Math.max(...vals) : 0;
    const qMin = gradedCount > 0 ? Math.min(...vals) : 0;

    return {
      index: qi,
      key: q.key || `S${qi + 1}`,
      label: q.label || `S${qi + 1}`,
      outcome: q.outcome || '',
      maxScore: maxQ,
      average: qAvg,
      successRate,
      fullCount,
      zeroCount,
      max: qMax,
      min: qMin,
      needsRemediation: gradedCount > 0 && successRate < warnThr,
    };
  });

  const weakQuestions = questionStats.filter((qs) => qs.needsRemediation);

  // Not dağılımı (MEB 5'lik skala aralıkları)
  const bands = [
    { label: '0–49', desc: 'Geliştirilmeli', min: 0, max: 49, color: 'danger', count: 0 },
    { label: '50–59', desc: 'Geçer', min: 50, max: 59, color: 'warn', count: 0 },
    { label: '60–69', desc: 'Orta', min: 60, max: 69, color: 'info', count: 0 },
    { label: '70–84', desc: 'İyi', min: 70, max: 84, color: 'ok', count: 0 },
    { label: '85–100', desc: 'Pekiyi', min: 85, max: 999, color: 'great', count: 0 },
  ];
  for (const t of totals) {
    const b = bands.find((item) => t >= item.min && t <= item.max);
    if (b) b.count++;
  }
  const distribution = bands.map((b) => ({
    ...b,
    percent: gradedCount > 0 ? (b.count / gradedCount) * 100 : 0,
  }));

  // Şube bazlı karşılaştırma
  const secMap = new Map();
  for (const st of list) {
    const sec = st.section || 'Genel';
    if (!secMap.has(sec)) secMap.set(sec, []);
    secMap.get(sec).push(st);
  }
  const sections = Array.from(secMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0], 'tr'))
    .map(([section, secStudents]) => {
      const sGraded = secStudents.filter((s) => s.status === 'graded' || s.status === 'review');
      const sAbsent = secStudents.filter((s) => s.status === 'absent');
      const sPending = secStudents.filter((s) => s.status === 'pending');
      const sTotals = sGraded.map((s) =>
        Array.isArray(s.scores) ? s.scores.reduce((a, b) => a + (Number(b) || 0), 0) : (Number(s.total) || 0)
      );
      const sAvg = sGraded.length > 0 ? sTotals.reduce((a, b) => a + b, 0) / sGraded.length : 0;
      const sPass = sTotals.filter((t) => t >= passThr).length;
      const questionAverages = questions.map((_, qi) => {
        if (sGraded.length === 0) return 0;
        const sum = sGraded.reduce((acc, s) => acc + (Array.isArray(s.scores) ? Number(s.scores[qi] ?? 0) : 0), 0);
        return sum / sGraded.length;
      });
      return {
        section,
        totalStudents: secStudents.length,
        gradedCount: sGraded.length,
        absentCount: sAbsent.length,
        pendingCount: sPending.length,
        average: sAvg,
        passRate: sGraded.length > 0 ? (sPass / sGraded.length) * 100 : 0,
        maxScore: sGraded.length > 0 ? Math.max(...sTotals) : 0,
        minScore: sGraded.length > 0 ? Math.min(...sTotals) : 0,
        questionAverages,
      };
    });

  return {
    totalStudents: list.length,
    gradedCount,
    absentCount: absent.length,
    pendingCount: pending.length,
    reviewCount,
    maxPossible,
    average,
    maxScore,
    minScore,
    stdDev,
    passCount,
    failCount,
    passRate,
    questionStats,
    weakQuestions,
    distribution,
    sections,
  };
}
