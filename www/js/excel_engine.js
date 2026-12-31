/**
 * Tam Bağımsız Çevrimdışı Excel (.xlsx / .xls / .csv) Motoru.
 * - OKUMA:
 *   * .xlsx: Saf JS ZIP + DecompressionStream + OOXML ayrıştırıcı (çevrimdışı).
 *   * .csv / .tsv: UTF-8 & Windows-1254 (Türkçe) otomatik algılama, ; / , / tab ayırıcı.
 *   * .xls: e-Okul HTML-tablo .xls & SpreadsheetML 2003 XML doğrudan çevrimdışı okunur;
 *     eski ikili BIFF .xls dosyalarında internet varsa SheetJS otomatik yüklenir.
 *   * e-Okul üst bilgi satırlarını otomatik atlar, Okul No / Ad / Soyad / Şube sütunlarını tahmin eder.
 * - YAZMA:
 *   * MEB Uyumlu 3-4 Sekmeli, Stilli, Renkli, Dinamik Formüllü Gerçek .xlsx Üretici (100% çevrimdışı).
 *     Sayfa 1: Öğrenci Puanları & Sınıf Özeti (=SUM, =AVERAGE, =MAX, =MIN, =STDEV.P, =IF)
 *     Sayfa 2: Soru & Kazanım Analizi (%50 altı kırmızı "Telafi Gerekli" vurgusu)
 *     Sayfa 3: Not Dağılımı (=COUNTIFS) & e-Okul Kopyalama Tablosu
 *     Sayfa 4 (Çok şubeli dışa aktarımda): Şube Karşılaştırma Özeti
 */

import { computeExamAnalytics } from './analytics.js';

// ---------------------------------------------------------------------------
// 1. Yardımcılar: Türkçe başlık normalizasyonu & Sütun tahmini
// ---------------------------------------------------------------------------
export function normalizeHeader(str) {
  return String(str || '')
    .toLocaleLowerCase('tr-TR')
    .replace(/ı/g, 'i')
    .replace(/İ/g, 'i')
    .replace(/ğ/g, 'g')
    .replace(/ü/g, 'u')
    .replace(/ş/g, 's')
    .replace(/ö/g, 'o')
    .replace(/ç/g, 'c')
    .replace(/[^a-z0-9]/g, '');
}

export function colIndexToExcelLetter(idx) {
  let n = idx + 1;
  let str = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    str = String.fromCharCode(65 + rem) + str;
    n = Math.floor((n - 1) / 26);
  }
  return str;
}

/**
 * Verilen satır dizisinde tüm satırlardaki en büyük sütun sayısını döndürür.
 */
export function getSheetMaxCols(rows) {
  let maxCols = 0;
  for (const r of rows || []) {
    if (Array.isArray(r) && r.length > maxCols) maxCols = r.length;
  }
  return maxCols;
}

/**
 * Belirli bir başlık satırı seçimine göre (headerRowIndex = -1 => başlık yok, tüm satırlar veri)
 * tüm sütunların A/B/C etiketlerini ve ilk dolu örnek değerlerini oluşturur.
 */
export function buildColumnMetadata(rows, headerRowIndex) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const maxCols = getSheetMaxCols(safeRows);
  const dataRows = headerRowIndex >= 0 ? safeRows.slice(headerRowIndex + 1) : safeRows.slice();
  const headerRow = headerRowIndex >= 0 ? (safeRows[headerRowIndex] || []) : [];

  const columns = [];
  for (let c = 0; c < maxCols; c++) {
    const letter = colIndexToExcelLetter(c);
    const rawHeader = String(headerRow[c] ?? '').replace(/\s+/g, ' ').trim();
    const shortHeader = rawHeader.length > 26 ? `${rawHeader.slice(0, 24)}…` : rawHeader;

    // Veri satırlarından ilk boş olmayan örnek değeri bul (kullanıcı sütunu anında tanısın)
    let sample = '';
    for (let r = 0; r < Math.min(dataRows.length, 15); r++) {
      const val = String((dataRows[r] || [])[c] ?? '').replace(/\s+/g, ' ').trim();
      if (val) {
        sample = val.length > 22 ? `${val.slice(0, 20)}…` : val;
        break;
      }
    }

    const labelParts = [`${letter} Sütunu`];
    if (shortHeader) labelParts.push(shortHeader);
    if (sample) labelParts.push(`ör: ${sample}`);

    columns.push({
      index: c,
      letter,
      header: rawHeader || `Sütun ${letter}`,
      sample,
      optionLabel: labelParts.join(' — '),
    });
  }

  return { maxCols, columns, dataRows };
}

export function guessMappingForHeaderRow(rows, headerRowIndex) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const noPatterns = ['okulno', 'ogrencino', 'ogrencinumarasi', 'numara', 'numarasi', 'ogrno', 'no'];
  const secPatterns = ['sinif', 'sube', 'sinifi', 'sinifsube', 'sinifisubesi', 'subesi', 'bolum'];
  const fullPatterns = ['adisoyadi', 'adsoyad', 'adivesoyadi', 'ogrenciadi', 'ogrenciadisoyadi', 'isimsoyisim'];
  const firstPatterns = ['adi', 'ad', 'isim', 'ismi'];
  const lastPatterns = ['soyadi', 'soyad', 'soyisim', 'soyismi'];

  const mapping = { no: -1, section: -1, fullName: -1, firstName: -1, lastName: -1 };
  let score = 0;

  if (headerRowIndex >= 0 && headerRowIndex < safeRows.length) {
    const row = safeRows[headerRowIndex] || [];
    for (let c = 0; c < row.length; c++) {
      const raw = String(row[c] ?? '').trim();
      // Uzun üst başlık cümlelerini (örn. "T.C. MEB 9-A Sınıf Listesi") sütun başlığı sanma!
      if (!raw || raw.length > 34) continue;
      const norm = normalizeHeader(raw);
      if (!norm) continue;
      if (norm === 'sirano' || norm === 'sira' || norm === 'sn') continue;

      if (mapping.no === -1 && noPatterns.some((p) => norm === p || norm.includes('okulno') || norm.includes('ogrno') || norm.includes('ogrencino'))) {
        mapping.no = c;
        score += 4;
      } else if (mapping.fullName === -1 && fullPatterns.some((p) => norm === p || norm.includes('adisoyad') || norm.includes('adsoyad'))) {
        mapping.fullName = c;
        score += 5;
      } else if (mapping.firstName === -1 && firstPatterns.includes(norm)) {
        mapping.firstName = c;
        score += 3;
      } else if (mapping.lastName === -1 && lastPatterns.includes(norm)) {
        mapping.lastName = c;
        score += 3;
      } else if (mapping.section === -1 && secPatterns.some((p) => norm === p || norm.includes('sinif') || norm.includes('sube'))) {
        mapping.section = c;
        score += 2;
      }
    }
    // Hem Adı Soyadı hem Adı/Soyadı yakalandıysa tutarlı tek modu seç
    if (mapping.fullName >= 0 && (mapping.firstName >= 0 || mapping.lastName >= 0)) {
      if (mapping.firstName >= 0 && mapping.lastName >= 0) {
        mapping.fullName = -1;
      } else {
        mapping.firstName = -1;
        mapping.lastName = -1;
      }
    }
  }

  return { mapping, score };
}

export function detectColumnsAndHeader(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    return {
      headerRowIndex: -1,
      headers: [],
      columns: [],
      mapping: { no: -1, section: -1, fullName: -1, firstName: -1, lastName: -1 },
      dataRows: [],
      detectedSection: '',
    };
  }

  // e-Okul başlık satırlarından şube yakala (örn. "9 / A Şubesi Sınıf Listesi" veya "10-B")
  let detectedSection = '';
  for (let r = 0; r < Math.min(rows.length, 12); r++) {
    const joined = (rows[r] || []).join(' ');
    const m = joined.match(/\b(9|10|11|12|5|6|7|8)\s*[-/]\s*([A-ZÇĞİÖŞÜ])\b/i);
    if (m) {
      detectedSection = `${m[1]}-${m[2].toUpperCase()}`;
      break;
    }
  }

  let bestRowIdx = -1;
  let bestScore = 0;
  let bestMapping = { no: -1, section: -1, fullName: -1, firstName: -1, lastName: -1 };

  const scanLimit = Math.min(rows.length, 25);
  for (let r = 0; r < scanLimit; r++) {
    const nonEmptyCount = (rows[r] || []).filter((cell) => String(cell ?? '').trim() !== '').length;
    if (nonEmptyCount < 2) continue; // Tek hücreli üst başlık satırını atla
    const { mapping, score } = guessMappingForHeaderRow(rows, r);
    if (score > bestScore) {
      bestScore = score;
      bestRowIdx = r;
      bestMapping = mapping;
    }
  }

  // Hiç güvenilir başlık satırı yoksa (score < 4) başlık yok (-1) kabul et ve içerikten tahmin et
  if (bestScore < 4) {
    bestRowIdx = -1;
    bestMapping = { no: -1, section: -1, fullName: -1, firstName: -1, lastName: -1 };
    const meta = buildColumnMetadata(rows, -1);
    // İlk birkaç veri satırından sayısal (Okul No) ve metinsel (Ad Soyad) sütunları tahmin et
    const sampleRows = meta.dataRows.slice(0, 8);
    for (let c = 0; c < meta.maxCols; c++) {
      const vals = sampleRows.map((r) => String((r || [])[c] ?? '').trim()).filter(Boolean);
      if (vals.length === 0) continue;
      const numRatio = vals.filter((v) => /^\d{2,6}$/.test(v.replace(/\.0$/, ''))).length / vals.length;
      const textRatio = vals.filter((v) => /[a-zA-ZçğıöşüÇĞİÖŞÜ]{2,}/.test(v)).length / vals.length;
      if (bestMapping.no === -1 && numRatio >= 0.6) {
        bestMapping.no = c;
      } else if (bestMapping.fullName === -1 && textRatio >= 0.6) {
        bestMapping.fullName = c;
      }
    }
    return {
      headerRowIndex: -1,
      headers: meta.columns.map((col) => col.header),
      columns: meta.columns,
      mapping: bestMapping,
      dataRows: meta.dataRows,
      detectedSection,
    };
  }

  const meta = buildColumnMetadata(rows, bestRowIdx);
  return {
    headerRowIndex: bestRowIdx,
    headers: meta.columns.map((col) => col.header),
    columns: meta.columns,
    mapping: bestMapping,
    dataRows: meta.dataRows,
    detectedSection,
  };
}

export function extractStudentsFromMapping(dataRows, mapping, defaultSection = 'Genel') {
  const out = [];
  const seen = new Set();

  for (const row of dataRows) {
    if (!Array.isArray(row)) continue;
    const noRaw = mapping.no >= 0 ? String(row[mapping.no] ?? '').trim() : '';
    const secRaw = mapping.section >= 0 ? String(row[mapping.section] ?? '').trim() : '';

    let fullName = '';
    const hasSplit = mapping.firstName >= 0 || mapping.lastName >= 0;
    if (mapping.fullName >= 0 && !hasSplit) {
      fullName = String(row[mapping.fullName] ?? '').trim();
    } else if (hasSplit) {
      const f = mapping.firstName >= 0 ? String(row[mapping.firstName] ?? '').trim() : '';
      const l = mapping.lastName >= 0 ? String(row[mapping.lastName] ?? '').trim() : '';
      fullName = `${f} ${l}`.trim();
    } else if (mapping.fullName >= 0) {
      fullName = String(row[mapping.fullName] ?? '').trim();
    }

    const cleanNo = noRaw.replace(/\.0$/, '').trim();
    const normName = normalizeHeader(fullName);
    if (!cleanNo && !fullName) continue;

    // Alt toplam / imza / yinelenen başlık satırlarını temizle (gerçek numaralı öğrencileri koru)
    const isNoNumeric = /^\d+$/.test(cleanNo);
    if (!isNoNumeric && (normName.includes('toplam') || normName.includes('ogrencisayisi') || normName.includes('mudur') || normName.includes('imza'))) {
      continue;
    }
    if (normName === 'adisoyadi' || normName === 'adi' || normName === 'adsoyad' || normalizeHeader(cleanNo).includes('okulno')) {
      continue;
    }
    if (!fullName) continue;

    const section = secRaw || defaultSection || 'Genel';
    const uniqKey = `${section.toUpperCase()}::${cleanNo}::${normName}`;
    if (seen.has(uniqKey)) continue;
    seen.add(uniqKey);

    out.push({
      studentNo: cleanNo,
      fullName: fullName.replace(/\s+/g, ' '),
      section,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. CSV / HTML(.xls) / OOXML(.xlsx) Okuyucular
// ---------------------------------------------------------------------------
export function decodeTextSmart(uint8) {
  let text = new TextDecoder('utf-8').decode(uint8);
  if (text.includes('\uFFFD')) {
    try {
      text = new TextDecoder('windows-1254').decode(uint8);
    } catch {
      // UTF-8 ile devam et
    }
  }
  return text;
}

export function parseCSV(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const firstLines = clean.split(/\r?\n/).slice(0, 5).join('\n');
  const semiCount = (firstLines.match(/;/g) || []).length;
  const commaCount = (firstLines.match(/,/g) || []).length;
  const tabCount = (firstLines.match(/\t/g) || []).length;
  let delim = ',';
  if (tabCount >= semiCount && tabCount > commaCount) delim = '\t';
  else if (semiCount >= commaCount) delim = ';';

  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(cell.trim());
      cell = '';
    } else if (ch === '\n') {
      row.push(cell.trim());
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch !== '\r') {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c !== ''));
}

function parseHtmlTable(text) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(text, 'text/html');
  const tables = Array.from(doc.querySelectorAll('table'));
  if (tables.length === 0) return [];
  // En fazla satırı olan tabloyu seç
  tables.sort((a, b) => b.querySelectorAll('tr').length - a.querySelectorAll('tr').length);
  const trs = tables[0].querySelectorAll('tr');
  const rows = [];
  trs.forEach((tr) => {
    const cells = [];
    tr.querySelectorAll('th, td').forEach((td) => {
      const txt = (td.textContent || '').replace(/\s+/g, ' ').trim();
      const span = Math.max(1, Math.min(20, parseInt(td.getAttribute('colspan') || '1', 10) || 1));
      cells.push(txt);
      // Birleştirilmiş hücrelerin sütun hizasını koru
      for (let k = 1; k < span; k++) cells.push('');
    });
    if (cells.some((c) => c !== '')) rows.push(cells);
  });
  return rows;
}

function parseSpreadsheetML(text) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(text, 'application/xml');
  const worksheets = doc.getElementsByTagName('Worksheet');
  const sheets = [];
  for (let w = 0; w < worksheets.length; w++) {
    const ws = worksheets[w];
    const name = ws.getAttribute('ss:Name') || ws.getAttribute('Name') || `Sayfa ${w + 1}`;
    const rowNodes = ws.getElementsByTagName('Row');
    const rows = [];
    for (let r = 0; r < rowNodes.length; r++) {
      const cellNodes = rowNodes[r].getElementsByTagName('Cell');
      const arr = [];
      let colIdx = 0;
      for (let c = 0; c < cellNodes.length; c++) {
        const idxAttr = cellNodes[c].getAttribute('ss:Index') || cellNodes[c].getAttribute('Index');
        if (idxAttr) colIdx = parseInt(idxAttr, 10) - 1;
        const dataNode = cellNodes[c].getElementsByTagName('Data')[0];
        arr[colIdx] = dataNode ? (dataNode.textContent || '').trim() : '';
        colIdx++;
      }
      for (let k = 0; k < arr.length; k++) if (arr[k] === undefined) arr[k] = '';
      if (arr.some((v) => v !== '')) rows.push(arr);
    }
    sheets.push({ name, rows });
  }
  return sheets;
}

async function inflateRaw(bytes) {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Tarayıcı yerleşik ZIP açmayı (DecompressionStream) desteklemiyor.');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  writer.write(bytes);
  writer.close();
  const res = new Response(ds.readable);
  return new Uint8Array(await res.arrayBuffer());
}

async function unzipEntries(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let eocd = -1;
  for (let i = data.length - 22; i >= Math.max(0, data.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('Geçersiz .xlsx (ZIP) dosya yapısı.');

  const cdOffset = view.getUint32(eocd + 16, true);
  const entryCount = view.getUint16(eocd + 10, true);
  const files = new Map();
  let ptr = cdOffset;
  const decoder = new TextDecoder('utf-8');

  for (let i = 0; i < entryCount; i++) {
    if (view.getUint32(ptr, true) !== 0x02014b50) break;
    const method = view.getUint16(ptr + 10, true);
    const compSize = view.getUint32(ptr + 20, true);
    const nameLen = view.getUint16(ptr + 28, true);
    const extraLen = view.getUint16(ptr + 30, true);
    const commentLen = view.getUint16(ptr + 32, true);
    const localHeaderOffset = view.getUint32(ptr + 42, true);
    const fileName = decoder.decode(data.subarray(ptr + 46, ptr + 46 + nameLen));
    ptr += 46 + nameLen + extraLen + commentLen;

    const lNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const rawSlice = data.subarray(dataStart, dataStart + compSize);

    let content;
    if (method === 0) content = rawSlice;
    else if (method === 8) content = await inflateRaw(rawSlice);
    else continue;

    files.set(fileName, content);
  }
  return files;
}

function colLettersToIndex(letters) {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return idx - 1;
}

async function readXlsxNative(uint8) {
  const rawFiles = await unzipEntries(uint8);
  // Bazı Excel üreticilerinde yol büyük/küçük harf veya başındaki "/" farklı olabilir
  const files = new Map();
  for (const [k, v] of rawFiles.entries()) {
    files.set(k.replace(/^\/+/, '').toLowerCase(), v);
  }
  const getFile = (p) => files.get(p.replace(/^\/+/, '').toLowerCase());

  const decoder = new TextDecoder('utf-8');
  const parser = new DOMParser();

  const sharedStrings = [];
  if (getFile('xl/sharedStrings.xml')) {
    const doc = parser.parseFromString(decoder.decode(getFile('xl/sharedStrings.xml')), 'application/xml');
    const sis = doc.getElementsByTagName('si');
    for (let i = 0; i < sis.length; i++) {
      const ts = sis[i].getElementsByTagName('t');
      let txt = '';
      for (let j = 0; j < ts.length; j++) txt += ts[j].textContent || '';
      sharedStrings.push(txt);
    }
  }

  const relMap = new Map();
  if (getFile('xl/_rels/workbook.xml.rels')) {
    const relDoc = parser.parseFromString(decoder.decode(getFile('xl/_rels/workbook.xml.rels')), 'application/xml');
    const rels = relDoc.getElementsByTagName('Relationship');
    for (let i = 0; i < rels.length; i++) {
      const id = rels[i].getAttribute('Id');
      const target = (rels[i].getAttribute('Target') || '').replace(/^\.\.\//, '');
      const clean = target.startsWith('/') ? target.slice(1) : (target.toLowerCase().startsWith('xl/') ? target : `xl/${target}`);
      relMap.set(id, clean);
    }
  }

  const sheets = [];
  if (getFile('xl/workbook.xml')) {
    const wbDoc = parser.parseFromString(decoder.decode(getFile('xl/workbook.xml')), 'application/xml');
    const sheetNodes = wbDoc.getElementsByTagName('sheet');
    for (let i = 0; i < sheetNodes.length; i++) {
      const sName = sheetNodes[i].getAttribute('name') || `Sayfa ${i + 1}`;
      const rId =
        sheetNodes[i].getAttribute('r:id') ||
        sheetNodes[i].getAttributeNS('http://schemas.openxmlformats.org/officeDocument/2006/relationships', 'id');
      const path = relMap.get(rId) || `xl/worksheets/sheet${i + 1}.xml`;
      const sheetBytes = getFile(path);
      if (!sheetBytes) continue;

      const sDoc = parser.parseFromString(decoder.decode(sheetBytes), 'application/xml');
      const rowNodes = sDoc.getElementsByTagName('row');
      const rows = [];
      for (let r = 0; r < rowNodes.length; r++) {
        const cNodes = rowNodes[r].getElementsByTagName('c');
        const arr = [];
        for (let c = 0; c < cNodes.length; c++) {
          const cellNode = cNodes[c];
          const ref = cellNode.getAttribute('r') || '';
          const colMatch = ref.match(/^([A-Z]+)/);
          const colIdx = colMatch ? colLettersToIndex(colMatch[1]) : arr.length;
          const t = cellNode.getAttribute('t');
          let val = '';
          if (t === 's') {
            const v = cellNode.getElementsByTagName('v')[0];
            val = v ? (sharedStrings[Number(v.textContent)] ?? '') : '';
          } else if (t === 'inlineStr') {
            const isNode = cellNode.getElementsByTagName('is')[0];
            val = isNode ? isNode.textContent || '' : '';
          } else {
            const v = cellNode.getElementsByTagName('v')[0];
            val = v ? v.textContent || '' : '';
          }
          arr[colIdx] = val;
        }
        for (let k = 0; k < arr.length; k++) if (arr[k] === undefined) arr[k] = '';
        if (arr.some((v) => String(v).trim() !== '')) rows.push(arr);
      }
      sheets.push({ name: sName, rows });
    }
  }
  return sheets;
}

/**
 * Herhangi bir .xlsx, .xls (e-Okul HTML / XML / BIFF) veya .csv dosyasını sayfalara ayrıştırır.
 */
export async function readSpreadsheetFile(file) {
  const buf = await file.arrayBuffer();
  const uint8 = new Uint8Array(buf);
  const nameLower = (file.name || '').toLowerCase();

  // ZIP imzası (PK\x03\x04) -> Gerçek .xlsx
  const isZip = uint8.length >= 4 && uint8[0] === 0x50 && uint8[1] === 0x4b && uint8[2] === 0x03 && uint8[3] === 0x04;
  if (isZip || nameLower.endsWith('.xlsx')) {
    return readXlsxNative(uint8);
  }

  // Metin tabanlı format kontrolü (CSV, HTML tablosu olarak indirilen e-Okul .xls, XML SpreadsheetML)
  const sampleText = decodeTextSmart(uint8.subarray(0, Math.min(uint8.length, 4096))).trimStart();
  if (/^(<!doctype|<html|<table|<meta|<head)/i.test(sampleText)) {
    const fullText = decodeTextSmart(uint8);
    return [{ name: file.name.replace(/\.[^.]+$/, ''), rows: parseHtmlTable(fullText) }];
  }
  if (/^<\?xml/i.test(sampleText) && /Workbook/i.test(sampleText)) {
    const fullText = decodeTextSmart(uint8);
    return parseSpreadsheetML(fullText);
  }
  if (nameLower.endsWith('.csv') || nameLower.endsWith('.tsv') || nameLower.endsWith('.txt')) {
    const fullText = decodeTextSmart(uint8);
    return [{ name: file.name.replace(/\.[^.]+$/, ''), rows: parseCSV(fullText) }];
  }

  // Eski ikili BIFF .xls dosyası — window.XLSX varsa kullan, yoksa çevrimdışı açıklama ver
  if (typeof window !== 'undefined' && window.XLSX) {
    const wb = window.XLSX.read(uint8, { type: 'array' });
    return wb.SheetNames.map((sName) => ({
      name: sName,
      rows: window.XLSX.utils.sheet_to_json(wb.Sheets[sName], { header: 1, defval: '' }),
    }));
  }

  throw new Error(
    'Bu eski ikili .xls formatı çevrimdışı açılamadı. Dosyayı Excel\'de ".xlsx" veya ".csv" olarak "Farklı Kaydet" yapıp tekrar yükleyin.'
  );
}

// ---------------------------------------------------------------------------
// 3. Stilli & Formüllü Saf JS OOXML (.xlsx) Üretici (MEB Yazılı Analiz Raporu)
// ---------------------------------------------------------------------------
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function buildZipStore(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes = typeof entry.content === 'string' ? encoder.encode(entry.content) : entry.content;
    const crc = crc32(dataBytes);

    // Local file header (30 bytes + name)
    const lh = new Uint8Array(30 + nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(6, 0x0800, true); // UTF-8 flag
    lhv.setUint16(8, 0, true);      // STORE
    lhv.setUint16(10, 0, true);
    lhv.setUint16(12, 0x5621, true);
    lhv.setUint32(14, crc, true);
    lhv.setUint32(18, dataBytes.length, true);
    lhv.setUint32(22, dataBytes.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    lhv.setUint16(28, 0, true);
    lh.set(nameBytes, 30);

    localParts.push(lh, dataBytes);

    // Central directory header (46 bytes + name)
    const ch = new Uint8Array(46 + nameBytes.length);
    const chv = new DataView(ch.buffer);
    chv.setUint32(0, 0x02014b50, true);
    chv.setUint16(4, 20, true);
    chv.setUint16(6, 20, true);
    chv.setUint16(8, 0x0800, true); // UTF-8 flag
    chv.setUint16(10, 0, true);     // STORE
    chv.setUint16(12, 0, true);
    chv.setUint16(14, 0x5621, true);
    chv.setUint32(16, crc, true);
    chv.setUint32(20, dataBytes.length, true);
    chv.setUint32(24, dataBytes.length, true);
    chv.setUint16(28, nameBytes.length, true);
    chv.setUint16(30, 0, true);
    chv.setUint16(32, 0, true);
    chv.setUint16(34, 0, true);
    chv.setUint16(36, 0, true);
    chv.setUint32(38, 0, true);
    chv.setUint32(42, offset, true);
    ch.set(nameBytes, 46);
    centralParts.push(ch);

    offset += lh.length + dataBytes.length;
  }

  const cdStart = offset;
  let cdSize = 0;
  for (const p of centralParts) cdSize += p.length;

  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cdSize, true);
  ev.setUint32(16, cdStart, true);
  ev.setUint16(20, 0, true);

  const totalLen = offset + cdSize + 22;
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of localParts) { out.set(p, pos); pos += p.length; }
  for (const p of centralParts) { out.set(p, pos); pos += p.length; }
  out.set(eocd, pos);
  return out;
}

function xmlEsc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colIndexToLetter(idx) {
  let n = idx + 1;
  let str = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    str = String.fromCharCode(65 + rem) + str;
    n = Math.floor((n - 1) / 26);
  }
  return str;
}

function sanitizeSheetName(name) {
  return String(name || 'Sayfa')
    .replace(/[\\/*?:[\]]/g, '')
    .trim()
    .slice(0, 31) || 'Sayfa';
}

/**
 * Hücre stilleri (xl/styles.xml):
 * 0: Normal
 * 1: Başlık Bandı (Lacivert arkaplan, beyaz kalın 13pt)
 * 2: Üst Bilgi Etiket/Değer (Açık gri-mavi, kalın)
 * 3: Tablo Başlığı (Koyu slate #1E293B, beyaz kalın, ortalı, kenarlıklı)
 * 4: Metin Hücresi (sola hizalı, kenarlıklı)
 * 5: Sayı Hücresi (ortalı, kenarlıklı)
 * 6: Başarılı / Yeşil (açık yeşil #DCFCE7, koyu yeşil kalın, ortalı, kenarlıklı)
 * 7: Uyarı / Kırmızı (açık kırmızı #FEE2E2, koyu kırmızı kalın, ortalı, kenarlıklı)
 * 8: Girmedi G / Amber (açık sarı #FEF3C7, koyu amber italik, ortalı, kenarlıklı)
 * 9: Özet Satırı Sayı (açık mavi #DBEAFE, kalın, 0.00 format, ortalı, kenarlıklı)
 * 10: Özet Satırı Etiket (açık mavi #DBEAFE, kalın, sola hizalı, kenarlıklı)
 * 11: Yüzde Normal (0.0%, ortalı, kenarlıklı)
 * 12: Yüzde Kırmızı <50% (0.0%, kalın, kırmızı dolgu, ortalı, kenarlıklı)
 * 13: Yüzde Yeşil >=70% (0.0%, kalın, yeşil dolgu, ortalı, kenarlıklı)
 * 14: Ondalık Sayı 0.00 (ortalı, kenarlıklı)
 */
function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="0.00"/>
    <numFmt numFmtId="165" formatCode="0.0%"/>
  </numFmts>
  <fonts count="7">
    <font><sz val="10"/><name val="Calibri"/><color rgb="FF0F172A"/></font>
    <font><b/><sz val="13"/><name val="Calibri"/><color rgb="FFFFFFFF"/></font>
    <font><b/><sz val="10"/><name val="Calibri"/><color rgb="FF0F172A"/></font>
    <font><b/><sz val="10"/><name val="Calibri"/><color rgb="FFFFFFFF"/></font>
    <font><b/><sz val="10"/><name val="Calibri"/><color rgb="FF166534"/></font>
    <font><b/><sz val="10"/><name val="Calibri"/><color rgb="FF991B1B"/></font>
    <font><i/><b/><sz val="10"/><name val="Calibri"/><color rgb="FF92400E"/></font>
  </fonts>
  <fills count="8">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E3A8A"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1E293B"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="15">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="4" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="4" fillId="5" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="5" fillId="6" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="6" fillId="7" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="2" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="165" fontId="5" fillId="6" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="165" fontId="4" fillId="5" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;
}

function renderCellXml(rNum, cIdx, cellSpec) {
  const ref = `${colIndexToLetter(cIdx)}${rNum}`;
  if (cellSpec === null || cellSpec === undefined) return '';
  const spec = typeof cellSpec === 'object' && !Array.isArray(cellSpec) ? cellSpec : { v: cellSpec };
  const sAttr = spec.s !== undefined ? ` s="${spec.s}"` : '';

  if (spec.f) {
    // Formül hücresi (cached value opsiyonel)
    const vTag = spec.v !== undefined && spec.v !== null && spec.v !== ''
      ? `<v>${xmlEsc(spec.v)}</v>`
      : '';
    const tAttr = typeof spec.v === 'string' ? ' t="str"' : '';
    return `<c r="${ref}"${sAttr}${tAttr}><f>${xmlEsc(spec.f)}</f>${vTag}</c>`;
  }

  if (typeof spec.v === 'number' && Number.isFinite(spec.v)) {
    return `<c r="${ref}"${sAttr}><v>${spec.v}</v></c>`;
  }

  return `<c r="${ref}"${sAttr} t="inlineStr"><is><t>${xmlEsc(spec.v ?? '')}</t></is></c>`;
}

function buildWorksheetXml({ rows, colWidths = [], merges = [], landscape = true }) {
  const colsXml = colWidths.length
    ? `<cols>${colWidths
        .map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`)
        .join('')}</cols>`
    : '';

  const rowsXml = rows
    .map((rowObj, idx) => {
      const rNum = idx + 1;
      const cells = Array.isArray(rowObj) ? rowObj : (rowObj.cells || []);
      const ht = !Array.isArray(rowObj) && rowObj.height ? ` ht="${rowObj.height}" customHeight="1"` : '';
      const cellsXml = cells.map((cell, cIdx) => renderCellXml(rNum, cIdx, cell)).join('');
      return `<row r="${rNum}"${ht}>${cellsXml}</row>`;
    })
    .join('');

  const mergesXml = merges.length
    ? `<mergeCells count="${merges.length}">${merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>`
    : '';

  const orient = landscape ? 'landscape' : 'portrait';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>
  <sheetViews><sheetView workbookViewId="0"/></sheetViews>
  <sheetFormatPr defaultRowHeight="20"/>
  ${colsXml}
  <sheetData>${rowsXml}</sheetData>
  ${mergesXml}
  <pageMargins left="0.35" right="0.35" top="0.45" bottom="0.45" header="0.2" footer="0.2"/>
  <pageSetup orientation="${orient}" paperSize="9" fitToWidth="1" fitToHeight="0"/>
</worksheet>`;
}

/**
 * Kapsamlı MEB Sınav Analizi Excel (.xlsx) dosyasını Uint8Array olarak üretir.
 */
export function generateMebAnalysisXlsx(exam, students, sectionFilter = 'ALL') {
  const filtered = sectionFilter && sectionFilter !== 'ALL'
    ? students.filter((s) => (s.section || 'Genel') === sectionFilter)
    : students;

  const stats = computeExamAnalytics(exam, filtered);
  const questions = exam.questions || [];
  const qCount = questions.length;
  const passThr = Number(exam.passThreshold ?? 50);
  const warnThr = Number(exam.outcomeWarnThreshold ?? 50);

  const sheets = [];

  // =========================================================================
  // SAYFA 1: Öğrenci Puan Listesi & Sınıf Özeti
  // =========================================================================
  const s1Name = sanitizeSheetName('Ogrenci Puanlari');
  const totalColsS1 = 4 + qCount + 2; // Sıra, No, Ad Soyad, Şube, S1..Sn, TOPLAM, DURUM
  const lastColLetterS1 = colIndexToLetter(totalColsS1 - 1);
  const firstQColIdx = 4; // E sütunu
  const lastQColIdx = 4 + qCount - 1;
  const totalColIdx = 4 + qCount;
  const statusColIdx = 4 + qCount + 1;
  const firstQCol = colIndexToLetter(firstQColIdx);
  const lastQCol = colIndexToLetter(lastQColIdx);
  const totalCol = colIndexToLetter(totalColIdx);

  const s1Rows = [];
  const s1Merges = [];

  // Başlık Bandı
  const titleText = `${exam.schoolName ? `${exam.schoolName} — ` : ''}${exam.title || 'Yazılı Sınav Puan Analizi'}`;
  const titleRow = [{ v: titleText, s: 1 }];
  for (let i = 1; i < totalColsS1; i++) titleRow.push({ v: '', s: 1 });
  s1Rows.push({ height: 28, cells: titleRow });
  s1Merges.push(`A1:${lastColLetterS1}1`);

  // Üst Bilgi Satırı 1
  const secDisplay = sectionFilter === 'ALL' ? (stats.sections.map((s) => s.section).join(', ') || 'Tümü') : sectionFilter;
  const metaRow1 = [
    { v: 'Ders:', s: 2 },
    { v: exam.subject || '-', s: 4 },
    { v: 'Sınıf / Şube:', s: 2 },
    { v: secDisplay, s: 4 },
    { v: 'Dönem:', s: 2 },
    { v: `${exam.academicYear || ''} ${exam.termLabel || ''}`.trim(), s: 4 },
  ];
  while (metaRow1.length < totalColsS1) metaRow1.push({ v: '', s: 4 });
  s1Rows.push({ height: 21, cells: metaRow1 });

  // Üst Bilgi Satırı 2
  const metaRow2 = [
    { v: 'Öğretmen:', s: 2 },
    { v: exam.teacherName || '-', s: 4 },
    { v: 'Sınav Tarihi:', s: 2 },
    { v: exam.examDate || '-', s: 4 },
    { v: 'Sınava Giren / Girmedi:', s: 2 },
    { v: `${stats.gradedCount} / ${stats.absentCount}`, s: 4 },
  ];
  while (metaRow2.length < totalColsS1) metaRow2.push({ v: '', s: 4 });
  s1Rows.push({ height: 21, cells: metaRow2 });

  // Boş ayırıcı satır
  s1Rows.push({ height: 8, cells: [] });

  // Tablo Başlığı (Satır 5)
  const headerCells = [
    { v: 'Sıra', s: 3 },
    { v: 'Okul No', s: 3 },
    { v: 'Adı Soyadı', s: 3 },
    { v: 'Şube', s: 3 },
    ...questions.map((q) => ({ v: `${q.label}\n(${q.maxScore}p)`, s: 3 })),
    { v: `TOPLAM\n(${stats.maxPossible}p)`, s: 3 },
    { v: 'DURUM', s: 3 },
  ];
  s1Rows.push({ height: 30, cells: headerCells });

  const dataStartRow = 6;
  const sortedStudents = [...filtered].sort((a, b) => {
    const sc = String(a.section || '').localeCompare(String(b.section || ''), 'tr');
    if (sc !== 0) return sc;
    const na = parseInt(a.studentNo, 10);
    const nb = parseInt(b.studentNo, 10);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb;
    return String(a.studentNo || '').localeCompare(String(b.studentNo || ''), 'tr');
  });

  sortedStudents.forEach((st, idx) => {
    const rNum = dataStartRow + idx;
    const noVal = /^\d+$/.test(String(st.studentNo || '').trim()) ? parseInt(st.studentNo, 10) : (st.studentNo || '');
    const rowCells = [
      { v: idx + 1, s: 5 },
      { v: noVal, s: 5 },
      { v: st.fullName || '', s: 4 },
      { v: st.section || 'Genel', s: 5 },
    ];

    if (st.status === 'absent') {
      for (let q = 0; q < qCount; q++) rowCells.push({ v: 'G', s: 8 });
      rowCells.push({ v: 'G', s: 8 });
      rowCells.push({ v: 'Girmedi', s: 8 });
    } else if (st.status === 'graded' || st.status === 'review') {
      const scArr = Array.isArray(st.scores) ? st.scores : new Array(qCount).fill(0);
      let sum = 0;
      for (let q = 0; q < qCount; q++) {
        const val = Number(scArr[q] ?? 0);
        sum += val;
        rowCells.push({ v: val, s: 5 });
      }
      const isPass = sum >= passThr;
      rowCells.push({
        f: `SUM(${firstQCol}${rNum}:${lastQCol}${rNum})`,
        v: sum,
        s: isPass ? 6 : 7,
      });
      rowCells.push({
        f: `IF(${totalCol}${rNum}="G","Girmedi",IF(${totalCol}${rNum}>=${passThr},"Başarılı","Geliştirilmeli"))`,
        v: isPass ? 'Başarılı' : 'Geliştirilmeli',
        s: isPass ? 6 : 7,
      });
    } else {
      // Okunmamış / beklemede
      for (let q = 0; q < qCount; q++) rowCells.push({ v: '', s: 5 });
      rowCells.push({ v: '', s: 5 });
      rowCells.push({ v: 'Okunmadı', s: 5 });
    }

    s1Rows.push({ height: 21, cells: rowCells });
  });

  const dataEndRow = Math.max(dataStartRow, dataStartRow + sortedStudents.length - 1);
  const hasStudents = sortedStudents.length > 0;

  // Alt Özet Satırları (Dinamik Excel Formülleri — "G" metin olduğu için AVERAGE/MAX/MIN otomatik hariç tutar!)
  const avgRowIdx = dataEndRow + 1;
  const avgCells = [
    { v: '', s: 10 },
    { v: '', s: 10 },
    { v: 'SINIF ORTALAMASI', s: 10 },
    { v: `${stats.gradedCount} kişi`, s: 10 },
    ...questions.map((q, qi) => {
      const col = colIndexToLetter(firstQColIdx + qi);
      return hasStudents
        ? { f: `IFERROR(AVERAGE(${col}${dataStartRow}:${col}${dataEndRow}),0)`, v: stats.questionStats[qi]?.average ?? 0, s: 9 }
        : { v: 0, s: 9 };
    }),
    hasStudents
      ? { f: `IFERROR(AVERAGE(${totalCol}${dataStartRow}:${totalCol}${dataEndRow}),0)`, v: stats.average, s: 9 }
      : { v: 0, s: 9 },
    { v: `%${stats.passRate.toFixed(1)} Başarı`, s: 10 },
  ];
  s1Rows.push({ height: 22, cells: avgCells });

  const pctCells = [
    { v: '', s: 10 },
    { v: '', s: 10 },
    { v: 'SORU BAŞARI YÜZDESİ (%)', s: 10 },
    { v: '', s: 10 },
    ...questions.map((q, qi) => {
      const col = colIndexToLetter(firstQColIdx + qi);
      const ratio = (stats.questionStats[qi]?.successRate ?? 0) / 100;
      const stIdx = ratio * 100 < warnThr ? 12 : (ratio * 100 >= 70 ? 13 : 11);
      return hasStudents && q.maxScore > 0
        ? { f: `IFERROR(${col}${avgRowIdx}/${q.maxScore},0)`, v: Number(ratio.toFixed(4)), s: stIdx }
        : { v: 0, s: 11 };
    }),
    hasStudents && stats.maxPossible > 0
      ? { f: `IFERROR(${totalCol}${avgRowIdx}/${stats.maxPossible},0)`, v: Number((stats.average / stats.maxPossible).toFixed(4)), s: 11 }
      : { v: 0, s: 11 },
    { v: '', s: 10 },
  ];
  s1Rows.push({ height: 22, cells: pctCells });

  const maxCells = [
    { v: '', s: 10 },
    { v: '', s: 10 },
    { v: 'EN YÜKSEK PUAN', s: 10 },
    { v: '', s: 10 },
    ...questions.map((_, qi) => {
      const col = colIndexToLetter(firstQColIdx + qi);
      return hasStudents
        ? { f: `IFERROR(MAX(${col}${dataStartRow}:${col}${dataEndRow}),0)`, v: stats.questionStats[qi]?.max ?? 0, s: 5 }
        : { v: 0, s: 5 };
    }),
    hasStudents
      ? { f: `IFERROR(MAX(${totalCol}${dataStartRow}:${totalCol}${dataEndRow}),0)`, v: stats.maxScore, s: 6 }
      : { v: 0, s: 5 },
    { v: '', s: 10 },
  ];
  s1Rows.push({ height: 20, cells: maxCells });

  const minCells = [
    { v: '', s: 10 },
    { v: '', s: 10 },
    { v: 'EN DÜŞÜK PUAN', s: 10 },
    { v: '', s: 10 },
    ...questions.map((_, qi) => {
      const col = colIndexToLetter(firstQColIdx + qi);
      return hasStudents
        ? { f: `IFERROR(MIN(${col}${dataStartRow}:${col}${dataEndRow}),0)`, v: stats.questionStats[qi]?.min ?? 0, s: 5 }
        : { v: 0, s: 5 };
    }),
    hasStudents
      ? { f: `IFERROR(MIN(${totalCol}${dataStartRow}:${totalCol}${dataEndRow}),0)`, v: stats.minScore, s: 7 }
      : { v: 0, s: 5 },
    { v: `Std. Sapma: ${stats.stdDev.toFixed(2)}`, s: 10 },
  ];
  s1Rows.push({ height: 20, cells: minCells });

  const s1ColWidths = [6, 11, 28, 10, ...questions.map(() => 10), 12, 16];
  sheets.push({
    name: s1Name,
    xml: buildWorksheetXml({ rows: s1Rows, colWidths: s1ColWidths, merges: s1Merges, landscape: true }),
  });

  // =========================================================================
  // SAYFA 2: Soru & Kazanım Bazlı Analiz
  // =========================================================================
  const s2Name = sanitizeSheetName('Soru Analizi');
  const s2Rows = [];
  const s2Merges = ['A1:I1'];

  s2Rows.push({
    height: 28,
    cells: [
      { v: `SORU & KAZANIM BAZLI BAŞARI ANALİZİ — ${exam.title || ''}`, s: 1 },
      { v: '', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 },
      { v: '', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 },
    ],
  });
  s2Rows.push({
    height: 20,
    cells: [
      { v: 'Uyarı Eşiği:', s: 2 },
      { v: `%${warnThr} altı Telafi Gerekli`, s: 4 },
      { v: 'Sınava Giren:', s: 2 },
      { v: stats.gradedCount, s: 5 },
      { v: 'Sınıf Ortalaması:', s: 2 },
      { v: Number(stats.average.toFixed(2)), s: 9 },
      { v: 'Genel Başarı:', s: 2 },
      { v: Number((stats.passRate / 100).toFixed(4)), s: stats.passRate >= 50 ? 13 : 12 },
      { v: '', s: 4 },
    ],
  });
  s2Rows.push({ height: 8, cells: [] });

  s2Rows.push({
    height: 28,
    cells: [
      { v: 'Soru', s: 3 },
      { v: 'Kazanım / Konu', s: 3 },
      { v: 'Max Puan', s: 3 },
      { v: 'Sınava Giren', s: 3 },
      { v: 'Soru Ortalaması', s: 3 },
      { v: 'Başarı (%)', s: 3 },
      { v: 'Tam Puan Alan', s: 3 },
      { v: 'Sıfır Alan', s: 3 },
      { v: 'Değerlendirme', s: 3 },
    ],
  });

  questions.forEach((q, qi) => {
    const qs = stats.questionStats[qi] || { average: 0, successRate: 0, fullCount: 0, zeroCount: 0 };
    const col = colIndexToLetter(firstQColIdx + qi);
    const rangeRef = `'${s1Name}'!${col}${dataStartRow}:${col}${dataEndRow}`;
    const rNum = 5 + qi;
    const ratio = qs.successRate / 100;
    const pctStyle = qs.successRate < warnThr ? 12 : (qs.successRate >= 70 ? 13 : 11);
    const evalText = qs.successRate < warnThr
      ? 'Telafi Gerekli'
      : (qs.successRate >= 70 ? 'Yeterli / Başarılı' : 'Orta Düzey');
    const evalStyle = qs.successRate < warnThr ? 7 : (qs.successRate >= 70 ? 6 : 8);

    s2Rows.push({
      height: 22,
      cells: [
        { v: q.label, s: 5 },
        { v: q.outcome || `${q.label} Sorusu`, s: 4 },
        { v: Number(q.maxScore), s: 5 },
        hasStudents ? { f: `COUNT(${rangeRef})`, v: stats.gradedCount, s: 5 } : { v: 0, s: 5 },
        hasStudents ? { f: `IFERROR(AVERAGE(${rangeRef}),0)`, v: Number(qs.average.toFixed(2)), s: 14 } : { v: 0, s: 14 },
        hasStudents && q.maxScore > 0
          ? { f: `IFERROR(E${rNum}/C${rNum},0)`, v: Number(ratio.toFixed(4)), s: pctStyle }
          : { v: 0, s: 11 },
        hasStudents ? { f: `COUNTIF(${rangeRef},C${rNum})`, v: qs.fullCount, s: 5 } : { v: 0, s: 5 },
        hasStudents ? { f: `COUNTIF(${rangeRef},0)`, v: qs.zeroCount, s: 5 } : { v: 0, s: 5 },
        {
          f: `IF(F${rNum}<${(warnThr / 100).toFixed(2)},"Telafi Gerekli",IF(F${rNum}>=0.7,"Yeterli / Başarılı","Orta Düzey"))`,
          v: evalText,
          s: evalStyle,
        },
      ],
    });
  });

  // Toplam / Genel Satır
  const s2EndRow = 4 + qCount;
  s2Rows.push({
    height: 24,
    cells: [
      { v: 'GENEL', s: 10 },
      { v: 'Tüm Sorular Toplamı / Ortalaması', s: 10 },
      { f: `SUM(C5:C${s2EndRow})`, v: stats.maxPossible, s: 9 },
      { v: stats.gradedCount, s: 9 },
      { f: `SUM(E5:E${s2EndRow})`, v: Number(stats.average.toFixed(2)), s: 9 },
      { f: `IFERROR(E${s2EndRow + 1}/C${s2EndRow + 1},0)`, v: stats.maxPossible ? Number((stats.average / stats.maxPossible).toFixed(4)) : 0, s: 11 },
      { v: '-', s: 10 },
      { v: '-', s: 10 },
      { v: stats.weakQuestions.length > 0 ? `${stats.weakQuestions.length} soruda telafi gerekli` : 'Tüm kazanımlar yeterli', s: stats.weakQuestions.length > 0 ? 7 : 6 },
    ],
  });

  // En Zor / En Kolay Soru ve Telafi Özeti (Zümre Raporu için)
  if (stats.gradedCount > 0 && stats.questionStats.length > 0) {
    const sortedByRate = [...stats.questionStats].sort((a, b) => a.successRate - b.successRate);
    const hardest = sortedByRate[0];
    const easiest = sortedByRate[sortedByRate.length - 1];
    const summaryStart = s2Rows.length + 2;
    s2Rows.push({ height: 10, cells: [] });
    s2Rows.push({
      height: 22,
      cells: [
        { v: 'En Zor Soru:', s: 2 },
        {
          v: `${hardest.label} (%${hardest.successRate.toFixed(1)})${hardest.outcome ? ` — ${hardest.outcome}` : ''}`,
          s: hardest.successRate < warnThr ? 7 : 4,
        },
        { v: '', s: 4 }, { v: '', s: 4 }, { v: '', s: 4 }, { v: '', s: 4 }, { v: '', s: 4 }, { v: '', s: 4 }, { v: '', s: 4 },
      ],
    });
    s2Merges.push(`B${summaryStart}:I${summaryStart}`);

    s2Rows.push({
      height: 22,
      cells: [
        { v: 'En Başarılı:', s: 2 },
        {
          v: `${easiest.label} (%${easiest.successRate.toFixed(1)})${easiest.outcome ? ` — ${easiest.outcome}` : ''}`,
          s: 6,
        },
        { v: '', s: 6 }, { v: '', s: 6 }, { v: '', s: 6 }, { v: '', s: 6 }, { v: '', s: 6 }, { v: '', s: 6 }, { v: '', s: 6 },
      ],
    });
    s2Merges.push(`B${summaryStart + 1}:I${summaryStart + 1}`);
  }

  sheets.push({
    name: s2Name,
    xml: buildWorksheetXml({
      rows: s2Rows,
      colWidths: [9, 42, 11, 13, 16, 13, 14, 12, 22],
      merges: s2Merges,
      landscape: true,
    }),
  });

  // =========================================================================
  // SAYFA 3: Not Dağılımı & e-Okul Kopyalama Listesi
  // =========================================================================
  const s3Name = sanitizeSheetName('Not Dagilimi ve e-Okul');
  const s3Rows = [];
  const s3Merges = ['A1:D1', 'F1:I1'];
  const totRange = `'${s1Name}'!${totalCol}${dataStartRow}:${totalCol}${dataEndRow}`;

  s3Rows.push({
    height: 28,
    cells: [
      { v: 'PUAN ARALIĞI DAĞILIMI', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 },
      { v: '', s: 0 },
      { v: 'e-OKUL HIZLI AKTARIM LİSTESİ', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 }, { v: '', s: 1 },
    ],
  });

  s3Rows.push({
    height: 24,
    cells: [
      { v: 'Puan Aralığı', s: 3 },
      { v: 'Not Karşılığı', s: 3 },
      { v: 'Öğrenci Sayısı', s: 3 },
      { v: 'Oran (%)', s: 3 },
      { v: '', s: 0 },
      { v: 'Okul No', s: 3 },
      { v: 'Adı Soyadı', s: 3 },
      { v: 'Şube', s: 3 },
      { v: 'Yazılı Puanı', s: 3 },
    ],
  });

  const distDefs = [
    { label: '0 - 49', desc: 'Geliştirilmeli (1)', min: 0, max: 49, count: stats.distribution[0].count, style: 7 },
    { label: '50 - 59', desc: 'Geçer (2)', min: 50, max: 59, count: stats.distribution[1].count, style: 8 },
    { label: '60 - 69', desc: 'Orta (3)', min: 60, max: 69, count: stats.distribution[2].count, style: 5 },
    { label: '70 - 84', desc: 'İyi (4)', min: 70, max: 84, count: stats.distribution[3].count, style: 6 },
    { label: '85 - 100', desc: 'Pekiyi (5)', min: 85, max: 100, count: stats.distribution[4].count, style: 6 },
    { label: 'Girmedi (G)', desc: 'Sınava Girmeyen', isAbsent: true, count: stats.absentCount, style: 8 },
  ];

  const maxRowsS3 = Math.max(distDefs.length + 2, sortedStudents.length);
  for (let i = 0; i < maxRowsS3; i++) {
    const rowCells = [];
    const rNum = 3 + i;
    if (i < distDefs.length) {
      const d = distDefs[i];
      const pct = stats.gradedCount > 0 && !d.isAbsent ? d.count / stats.gradedCount : 0;
      rowCells.push({ v: d.label, s: 4 });
      rowCells.push({ v: d.desc, s: 4 });
      if (d.isAbsent) {
        rowCells.push(hasStudents ? { f: `COUNTIF(${totRange},"G")`, v: d.count, s: d.style } : { v: 0, s: d.style });
        rowCells.push({ v: '-', s: 5 });
      } else {
        rowCells.push(
          hasStudents
            ? { f: `COUNTIFS(${totRange},">=${d.min}",${totRange},"<=${d.max}")`, v: d.count, s: d.style }
            : { v: 0, s: d.style }
        );
        rowCells.push(
          hasStudents
            ? { f: `IFERROR(C${rNum}/COUNT(${totRange}),0)`, v: Number(pct.toFixed(4)), s: 11 }
            : { v: 0, s: 11 }
        );
      }
    } else if (i === distDefs.length) {
      rowCells.push({ v: 'SINAVA GİREN TOPLAM', s: 10 });
      rowCells.push({ v: 'Genel Ortalama', s: 10 });
      rowCells.push(hasStudents ? { f: `COUNT(${totRange})`, v: stats.gradedCount, s: 9 } : { v: 0, s: 9 });
      rowCells.push({ v: Number(stats.average.toFixed(2)), s: 9 });
    } else {
      rowCells.push({ v: '', s: 0 }, { v: '', s: 0 }, { v: '', s: 0 }, { v: '', s: 0 });
    }

    rowCells.push({ v: '', s: 0 }); // E boş sütun

    if (i < sortedStudents.length) {
      const st = sortedStudents[i];
      const noVal = /^\d+$/.test(String(st.studentNo || '').trim()) ? parseInt(st.studentNo, 10) : (st.studentNo || '');
      const puanCell = st.status === 'absent'
        ? { v: 'G', s: 8 }
        : (st.status === 'graded' || st.status === 'review')
          ? { v: Number(st.total ?? 0), s: (st.total ?? 0) >= passThr ? 6 : 7 }
          : { v: '', s: 5 };
      rowCells.push({ v: noVal, s: 5 }, { v: st.fullName || '', s: 4 }, { v: st.section || 'Genel', s: 5 }, puanCell);
    }

    s3Rows.push({ height: 21, cells: rowCells });
  }

  sheets.push({
    name: s3Name,
    xml: buildWorksheetXml({
      rows: s3Rows,
      colWidths: [16, 20, 15, 13, 4, 11, 28, 10, 14],
      merges: s3Merges,
      landscape: true,
    }),
  });

  // =========================================================================
  // SAYFA 4 (Çok Şubeli İse): Şube Karşılaştırması
  // =========================================================================
  if (stats.sections.length > 1) {
    const s4Name = sanitizeSheetName('Sube Karsilastirma');
    const s4Cols = 4 + qCount + 2;
    const s4LastCol = colIndexToLetter(s4Cols - 1);
    const s4Rows = [];
    const s4Title = [{ v: `ŞUBE BAZLI KARŞILAŞTIRMA — ${exam.title || ''}`, s: 1 }];
    for (let i = 1; i < s4Cols; i++) s4Title.push({ v: '', s: 1 });
    s4Rows.push({ height: 28, cells: s4Title });
    s4Rows.push({
      height: 26,
      cells: [
        { v: 'Şube', s: 3 },
        { v: 'Sınava Giren', s: 3 },
        { v: 'Girmedi (G)', s: 3 },
        { v: 'Ortalama', s: 3 },
        ...questions.map((q) => ({ v: `${q.label} Ort.`, s: 3 })),
        { v: 'Başarı (%)', s: 3 },
        { v: 'En Yüksek / Düşük', s: 3 },
      ],
    });

    for (const sec of stats.sections) {
      const pctRatio = sec.passRate / 100;
      s4Rows.push({
        height: 22,
        cells: [
          { v: sec.section, s: 2 },
          { v: sec.gradedCount, s: 5 },
          { v: sec.absentCount, s: 8 },
          { v: Number(sec.average.toFixed(2)), s: 9 },
          ...sec.questionAverages.map((qa) => ({ v: Number(qa.toFixed(2)), s: 14 })),
          { v: Number(pctRatio.toFixed(4)), s: sec.passRate < 50 ? 12 : (sec.passRate >= 70 ? 13 : 11) },
          { v: `${sec.maxScore} / ${sec.minScore}`, s: 5 },
        ],
      });
    }

    sheets.push({
      name: s4Name,
      xml: buildWorksheetXml({
        rows: s4Rows,
        colWidths: [14, 13, 13, 12, ...questions.map(() => 10), 13, 18],
        merges: [`A1:${s4LastCol}1`],
        landscape: true,
      }),
    });
  }

  // OOXML Paket Dosyaları
  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets
    .map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`)
    .join('\n  ')}
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const wbXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    ${sheets.map((s, i) => `<sheet name="${xmlEsc(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('\n    ')}
  </sheets>
</workbook>`;

  const wbRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets
    .map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`)
    .join('\n  ')}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  const zipEntries = [
    { name: '[Content_Types].xml', content: contentTypesXml },
    { name: '_rels/.rels', content: rootRelsXml },
    { name: 'xl/workbook.xml', content: wbXml },
    { name: 'xl/_rels/workbook.xml.rels', content: wbRelsXml },
    { name: 'xl/styles.xml', content: buildStylesXml() },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, content: s.xml })),
  ];

  return buildZipStore(zipEntries);
}
