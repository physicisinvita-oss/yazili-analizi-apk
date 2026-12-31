/**
 * Kamera Görüntüsü Akıllı Kırpma, Ölçekleme ve Kontrast İyileştirme.
 * Canlı kameradaki yeşil kılavuz çerçeveyi (object-fit: cover koordinat dönüşümüyle)
 * tam isabetle kırpar; API gönderimi için hızlı (~150 KB) ve arşiv için küçük (~25 KB) JPEG üretir.
 */

function applyGentlePaperContrast(ctx, w, h) {
  try {
    const imgData = ctx.getImageData(0, 0, w, h);
    const d = imgData.data;
    // Hafif kontrast (+14%) — kurşun kalem ve ince mavi/kırmızı tükenmez rakamlarını belirginleştirir
    const factor = 1.14;
    const intercept = 128 * (1 - factor);
    for (let i = 0; i < d.length; i += 4) {
      let r = d[i] * factor + intercept;
      let g = d[i + 1] * factor + intercept;
      let b = d[i + 2] * factor + intercept;
      d[i] = r < 0 ? 0 : (r > 255 ? 255 : r);
      d[i + 1] = g < 0 ? 0 : (g > 255 ? 255 : g);
      d[i + 2] = b < 0 ? 0 : (b > 255 ? 255 : b);
    }
    ctx.putImageData(imgData, 0, 0);
  } catch {
    // Güvenlik / bellek kısıtında ham görüntüyü koru
  }
}

function renderScaledCanvas(source, sx, sy, sw, sh, maxLongEdge, enhance = true) {
  const scale = Math.min(1, maxLongEdge / Math.max(sw, sh));
  const dw = Math.max(1, Math.round(sw * scale));
  const dh = Math.max(1, Math.round(sh * scale));

  const canvas = document.createElement('canvas');
  canvas.width = dw;
  canvas.height = dh;
  const ctx = canvas.getContext('2d', { willReadFrequently: enhance });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, sx, sy, sw, sh, 0, 0, dw, dh);
  if (enhance) {
    applyGentlePaperContrast(ctx, dw, dh);
  }
  return canvas;
}

/**
 * Canlı <video> akışından, ekrandaki yeşil kılavuz çerçevesine denk gelen bölgeyi
 * (%12 güvenlik payıyla) kırpıp API ve küçük önizleme JPEG'leri olarak döndürür.
 */
export function captureCroppedFromVideo(videoEl, guideEl, enhance = true) {
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  if (!vw || !vh) {
    throw new Error('Kamera görüntüsü henüz hazır değil.');
  }

  let sx = 0;
  let sy = 0;
  let sw = vw;
  let sh = vh;

  if (guideEl) {
    const vRect = videoEl.getBoundingClientRect();
    const gRect = guideEl.getBoundingClientRect();

    if (vRect.width > 0 && vRect.height > 0 && gRect.width > 0 && gRect.height > 0) {
      // object-fit: cover için video -> viewport ölçeği ve taşma payı
      const scale = Math.max(vRect.width / vw, vRect.height / vh);
      const renderedW = vw * scale;
      const renderedH = vh * scale;
      const offsetX = (renderedW - vRect.width) / 2;
      const offsetY = (renderedH - vRect.height) / 2;

      const relLeft = gRect.left - vRect.left;
      const relTop = gRect.top - vRect.top;

      let rawX = (relLeft + offsetX) / scale;
      let rawY = (relTop + offsetY) / scale;
      let rawW = gRect.width / scale;
      let rawH = gRect.height / scale;

      // %12 güvenlik payı: kenara taşan öğrenci numarası veya TOPLAM kutusu kesilmesin
      const padX = rawW * 0.08;
      const padY = rawH * 0.16;
      sx = Math.max(0, Math.floor(rawX - padX));
      sy = Math.max(0, Math.floor(rawY - padY));
      sw = Math.min(vw - sx, Math.ceil(rawW + padX * 2));
      sh = Math.min(vh - sy, Math.ceil(rawH + padY * 2));
    }
  }

  const apiCanvas = renderScaledCanvas(videoEl, sx, sy, sw, sh, 1100, enhance);
  const thumbCanvas = renderScaledCanvas(videoEl, sx, sy, sw, sh, 440, false);

  return {
    imageDataUrl: apiCanvas.toDataURL('image/jpeg', 0.82),
    thumbnailDataUrl: thumbCanvas.toDataURL('image/jpeg', 0.70),
    width: apiCanvas.width,
    height: apiCanvas.height,
  };
}

/**
 * Galeriden / dosya seçiciden yüklenen bir fotoğrafı API & thumbnail boyutuna hazırlar.
 */
export async function processImageFile(file, enhance = true) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const apiCanvas = renderScaledCanvas(img, 0, 0, w, h, 1150, enhance);
        const thumbCanvas = renderScaledCanvas(img, 0, 0, w, h, 440, false);
        URL.revokeObjectURL(url);
        resolve({
          imageDataUrl: apiCanvas.toDataURL('image/jpeg', 0.82),
          thumbnailDataUrl: thumbCanvas.toDataURL('image/jpeg', 0.70),
          width: apiCanvas.width,
          height: apiCanvas.height,
        });
      } catch (err) {
        URL.revokeObjectURL(url);
        reject(err);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`Fotoğraf okunamadı: ${file.name || ''}`));
    };
    img.src = url;
  });
}

export function extractBase64Payload(dataUrl) {
  const m = String(dataUrl || '').match(/^data:([^;]+);base64,(.+)$/);
  if (!m) throw new Error('Geçersiz görsel veri biçimi.');
  return { mimeType: m[1], base64: m[2] };
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Kolaj için fotoğraf yüklenemedi.'));
    img.src = src;
  });
}

/**
 * 2 ile 6 adet kırpılmış yazılı puan şeridini üst üste tek bir numaralı kolaj görselinde
 * ("KAĞIT #1", "KAĞIT #2"...) birleştirir -> 1 API isteğinde 6 kağıt okunur (6x kota tasarrufu!).
 */
export async function buildExamBatchCollage(dataUrls, targetWidth = 1080) {
  if (!Array.isArray(dataUrls) || dataUrls.length === 0) {
    throw new Error('Kolaj için görsel yok.');
  }
  const imgs = [];
  for (const url of dataUrls) {
    imgs.push(await loadImageElement(url));
  }

  const bannerH = 34;
  const gap = 10;
  const scaledHeights = imgs.map((im) => {
    const w = im.naturalWidth || im.width || targetWidth;
    const h = im.naturalHeight || im.height || 260;
    return Math.max(120, Math.min(420, Math.round((h * targetWidth) / w)));
  });

  const totalH = scaledHeights.reduce((sum, h) => sum + bannerH + h + gap, gap);
  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = totalH;
  const ctx = canvas.getContext('2d');

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, targetWidth, totalH);

  let y = gap;
  imgs.forEach((im, idx) => {
    const h = scaledHeights[idx];
    // Koyu lacivert ayırıcı bant + net kağıt numarası
    ctx.fillStyle = '#1e3a8a';
    ctx.fillRect(0, y, targetWidth, bannerH);
    ctx.fillStyle = '#ffffff';
    ctx.font = 'bold 20px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.fillText(`=== KAGIT #${idx + 1} ===`, 16, y + bannerH / 2);

    y += bannerH;
    ctx.drawImage(im, 0, y, targetWidth, h);

    // İnce alt ayırıcı çizgi
    ctx.strokeStyle = '#94a3b8';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(0, y + h);
    ctx.lineTo(targetWidth, y + h);
    ctx.stroke();

    y += h + gap;
  });

  return {
    imageDataUrl: canvas.toDataURL('image/jpeg', 0.78),
    width: targetWidth,
    height: totalH,
    count: imgs.length,
  };
}
