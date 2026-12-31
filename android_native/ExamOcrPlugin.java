package com.egitim.yazilipuananaliz;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.ColorMatrix;
import android.graphics.ColorMatrixColorFilter;
import android.graphics.Paint;
import android.graphics.Rect;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.android.gms.tasks.Tasks;
import com.google.mlkit.vision.common.InputImage;
import com.google.mlkit.vision.text.Text;
import com.google.mlkit.vision.text.TextRecognition;
import com.google.mlkit.vision.text.TextRecognizer;
import com.google.mlkit.vision.text.latin.TextRecognizerOptions;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Android %100 Çevrimdışı Yazılı Puan Okuma (Google ML Kit On-Device) ve
 * Yerel Excel/JSON Kaydetme + Paylaşma Capacitor Eklentisi.
 */
@CapacitorPlugin(name = "ExamOcr")
public class ExamOcrPlugin extends Plugin {

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private TextRecognizer recognizer;

    private synchronized TextRecognizer getRecognizer() {
        if (recognizer == null) {
            recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS);
        }
        return recognizer;
    }

    @Override
    protected void handleOnDestroy() {
        super.handleOnDestroy();
        if (recognizer != null) {
            try {
                recognizer.close();
            } catch (Exception ignored) {
            }
            recognizer = null;
        }
        executor.shutdownNow();
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("available", true);
        ret.put("engine", "android_mlkit");
        ret.put("label", "Android ML Kit (Çevrimdışı / API Anahtarsız)");
        call.resolve(ret);
    }

    /**
     * Kırpılmış yazılı başlık + puan çizelgesi görselini iki aşamalı cihaz içi ML Kit ile okur:
     * 1) Tam şerit üzerinde S1..Sn ve TOPLAM basılı başlıklarının koordinatlarını ve öğrenci bilgilerini bulur.
     * 2) Her puan kutusunu ayrı ayrı yüksek kontrastla kırpıp büyütüp okur.
     */
    @PluginMethod
    public void recognizeExamSheet(PluginCall call) {
        final String imageDataUrl = call.getString("imageDataUrl", "");
        final int rawQCount = call.getInt("questionCount", 6);
        final int questionCount = Math.max(4, Math.min(12, rawQCount));

        if (imageDataUrl == null || imageDataUrl.trim().isEmpty()) {
            call.reject("Görsel verisi boş.");
            return;
        }

        executor.execute(() -> {
            Bitmap bitmap = null;
            try {
                bitmap = decodeDataUrlToBitmap(imageDataUrl);
                if (bitmap == null || bitmap.getWidth() < 16 || bitmap.getHeight() < 16) {
                    call.reject("Görsel çözümlenemedi.");
                    return;
                }

                JSObject result = runTwoPassExamOcr(bitmap, questionCount);
                call.resolve(result);
            } catch (Exception e) {
                call.reject("Android ML Kit okuma hatası: " + e.getMessage());
            } finally {
                if (bitmap != null && !bitmap.isRecycled()) {
                    bitmap.recycle();
                }
            }
        });
    }

    /**
     * Android WebView'de .xlsx veya .json dosyalarını Downloads/YaziliPuanAnaliz/ klasörüne kaydeder
     * ve isteğe bağlı olarak Android sistem paylaşım penceresini açar.
     */
    @PluginMethod
    public void saveAndShareFile(PluginCall call) {
        final String base64Data = call.getString("base64", "");
        final String rawName = call.getString("filename", "Yazili_Analiz.xlsx");
        final String mimeType = call.getString(
            "mimeType",
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        );
        final boolean openShare = Boolean.TRUE.equals(call.getBoolean("share", true));

        if (base64Data == null || base64Data.isEmpty()) {
            call.reject("Kaydedilecek dosya verisi boş.");
            return;
        }

        final String safeName = rawName.replaceAll("[^a-zA-Z0-9._-]", "_");

        executor.execute(() -> {
            try {
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                Context ctx = getContext();
                String savedLocation = "";

                // 1) Downloads/YaziliPuanAnaliz içine kalıcı kaydet (Android 10+ MediaStore — izin istemez)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
                    values.put(
                        MediaStore.Downloads.RELATIVE_PATH,
                        Environment.DIRECTORY_DOWNLOADS + "/YaziliPuanAnaliz"
                    );
                    ContentResolver resolver = ctx.getContentResolver();
                    Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri != null) {
                        try (OutputStream os = resolver.openOutputStream(uri)) {
                            if (os != null) {
                                os.write(bytes);
                                os.flush();
                            }
                        }
                        savedLocation = "İndirilenler/YaziliPuanAnaliz/" + safeName;
                    }
                } else {
                    File extDir = ctx.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
                    if (extDir != null) {
                        if (!extDir.exists()) extDir.mkdirs();
                        File outFile = new File(extDir, safeName);
                        try (FileOutputStream fos = new FileOutputStream(outFile)) {
                            fos.write(bytes);
                            fos.flush();
                        }
                        savedLocation = outFile.getAbsolutePath();
                    }
                }

                // 2) Paylaşım / Excel ile açma penceresi için cache kopyası oluştur
                if (openShare) {
                    File shareDir = new File(ctx.getCacheDir(), "shared_exports");
                    if (!shareDir.exists()) shareDir.mkdirs();
                    File shareFile = new File(shareDir, safeName);
                    try (FileOutputStream fos = new FileOutputStream(shareFile)) {
                        fos.write(bytes);
                        fos.flush();
                    }

                    Uri contentUri = FileProvider.getUriForFile(
                        ctx,
                        ctx.getPackageName() + ".fileprovider",
                        shareFile
                    );
                    Intent sendIntent = new Intent(Intent.ACTION_SEND);
                    sendIntent.setType(mimeType);
                    sendIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
                    sendIntent.putExtra(Intent.EXTRA_SUBJECT, safeName);
                    sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                    Intent chooser = Intent.createChooser(sendIntent, "Excel / Raporu Paylaş veya Aç");
                    if (getActivity() != null) {
                        getActivity().runOnUiThread(() -> getActivity().startActivity(chooser));
                    } else {
                        chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        ctx.startActivity(chooser);
                    }
                }

                JSObject ret = new JSObject();
                ret.put("savedPath", savedLocation);
                ret.put("filename", safeName);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Dosya kaydetme hatası: " + e.getMessage());
            }
        });
    }

    private static final Set<String> ALLOWED_HTTP_HOSTS = new HashSet<>(Arrays.asList(
        "integrate.api.nvidia.com",
        "openrouter.ai",
        "generativelanguage.googleapis.com",
        "aiplatform.googleapis.com"
    ));

    /**
     * Android APK içinde tarayıcı CORS kısıtına takılmadan izinli AI API uç noktalarına
     * GET veya POST atar (NVIDIA NIM, OpenRouter, Google AI Studio / Vertex Express).
     */
    @PluginMethod
    public void httpPost(PluginCall call) {
        final String targetUrl = call.getString("url", "");
        final String method = call.getString("method", "POST");
        final String bodyStr = call.getString("body", "{}");
        final JSObject headersObj = call.getObject("headers", new JSObject());

        if (targetUrl == null || targetUrl.isEmpty()) {
            call.reject("Hedef URL boş.");
            return;
        }

        final String reqMethod = "GET".equalsIgnoreCase(method) ? "GET" : "POST";

        executor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(targetUrl);
                String host = url.getHost() == null ? "" : url.getHost().toLowerCase(Locale.ROOT);
                if (!"https".equalsIgnoreCase(url.getProtocol()) || !ALLOWED_HTTP_HOSTS.contains(host)) {
                    call.reject("İzin verilmeyen hedef adres: " + host);
                    return;
                }

                byte[] outBytes = "POST".equals(reqMethod) ? bodyStr.getBytes(StandardCharsets.UTF_8) : null;
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod(reqMethod);
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(45000);
                conn.setRequestProperty("Accept", "application/json");
                conn.setRequestProperty("User-Agent", "YaziliPuanAnaliz-Android/1.0");
                if ("POST".equals(reqMethod) && outBytes != null) {
                    conn.setDoOutput(true);
                    conn.setFixedLengthStreamingMode(outBytes.length);
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                }

                if (headersObj != null) {
                    java.util.Iterator<String> keys = headersObj.keys();
                    while (keys.hasNext()) {
                        String k = keys.next();
                        String v = headersObj.optString(k, "");
                        if (!k.isEmpty() && !v.isEmpty()) {
                            conn.setRequestProperty(k, v);
                        }
                    }
                }

                if ("POST".equals(reqMethod) && outBytes != null) {
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(outBytes);
                        os.flush();
                    }
                }

                int status = conn.getResponseCode();
                InputStream is = (status >= 200 && status < 400) ? conn.getInputStream() : conn.getErrorStream();
                StringBuilder sb = new StringBuilder();
                if (is != null) {
                    try (BufferedReader br = new BufferedReader(new InputStreamReader(is, StandardCharsets.UTF_8))) {
                        String line;
                        while ((line = br.readLine()) != null) {
                            sb.append(line);
                        }
                    }
                }

                JSObject ret = new JSObject();
                ret.put("status", status);
                ret.put("ok", status >= 200 && status < 300);
                ret.put("rawText", sb.toString());
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Ağ hatası: " + e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    // -------------------------------------------------------------------------
    // Yardımcı Veri Yapıları ve İki Aşamalı ML Kit Puan Çizelgesi Analizi
    // -------------------------------------------------------------------------
    private static class BoxObs {
        final String text;
        final float minX;
        final float maxX;
        final float minY;
        final float maxY;
        final float confidence;

        BoxObs(String text, Rect r, int imgW, int imgH, float confidence) {
            this.text = text == null ? "" : text.trim();
            this.minX = Math.max(0f, Math.min(1f, r.left / (float) imgW));
            this.maxX = Math.max(0f, Math.min(1f, r.right / (float) imgW));
            this.minY = Math.max(0f, Math.min(1f, r.top / (float) imgH));
            this.maxY = Math.max(0f, Math.min(1f, r.bottom / (float) imgH));
            this.confidence = confidence;
        }

        float midX() { return (minX + maxX) * 0.5f; }
        float midY() { return (minY + maxY) * 0.5f; }
        float width() { return maxX - minX; }
        float height() { return maxY - minY; }
    }

    private Bitmap decodeDataUrlToBitmap(String dataUrl) {
        String b64 = dataUrl;
        int commaIdx = dataUrl.indexOf(',');
        if (commaIdx >= 0) {
            b64 = dataUrl.substring(commaIdx + 1);
        }
        byte[] decoded = Base64.decode(b64, Base64.DEFAULT);
        return BitmapFactory.decodeByteArray(decoded, 0, decoded.length);
    }

    private JSObject runTwoPassExamOcr(Bitmap bitmap, int questionCount) throws Exception {
        int imgW = bitmap.getWidth();
        int imgH = bitmap.getHeight();
        TextRecognizer tr = getRecognizer();

        // Pass 1: Tam şerit OCR
        Text pass1Text = Tasks.await(tr.process(InputImage.fromBitmap(bitmap, 0)));
        List<BoxObs> lineObs = new ArrayList<>();
        List<BoxObs> wordObs = new ArrayList<>();

        for (Text.TextBlock block : pass1Text.getTextBlocks()) {
            for (Text.Line line : block.getLines()) {
                Rect lr = line.getBoundingBox();
                if (lr != null && !line.getText().trim().isEmpty()) {
                    float conf = line.getConfidence();
                    lineObs.add(new BoxObs(line.getText(), lr, imgW, imgH, conf > 0 ? conf : 0.8f));
                }
                for (Text.Element el : line.getElements()) {
                    Rect er = el.getBoundingBox();
                    if (er != null && !el.getText().trim().isEmpty()) {
                        float conf = el.getConfidence();
                        wordObs.add(new BoxObs(el.getText(), er, imgW, imgH, conf > 0 ? conf : 0.8f));
                    }
                }
            }
        }

        // S1..Sn ve TOPLAM basılı başlıklarını bul
        List<BoxObs> anchorPool = new ArrayList<>(wordObs);
        anchorPool.addAll(lineObs);
        Map<Integer, BoxObs> colAnchors = new HashMap<>();

        for (BoxObs o : anchorPool) {
            String norm = normalizeTR(o.text).toUpperCase(Locale.ROOT);
            if (norm.equals("TOPLAM")) {
                BoxObs prev = colAnchors.get(questionCount);
                if (prev == null || o.width() < prev.width()) {
                    colAnchors.put(questionCount, o);
                }
                continue;
            }
            String compact = norm.replace("$", "S");
            if (compact.startsWith("S") && compact.length() >= 2 && compact.length() <= 3) {
                String numPart = compact.substring(1);
                if (numPart.matches("\\d+")) {
                    int qNum = Integer.parseInt(numPart);
                    if (qNum >= 1 && qNum <= questionCount) {
                        int idx = qNum - 1;
                        BoxObs prev = colAnchors.get(idx);
                        if (prev == null || o.width() < prev.width()) {
                            colAnchors.put(idx, o);
                        }
                    }
                }
            }
        }

        int totalCols = questionCount + 1;
        List<BoxObs> foundAnchors = new ArrayList<>(colAnchors.values());
        boolean tableFound = foundAnchors.size() >= 2;

        float headerRowMidY = 0.56f;
        float headerRowMaxY = 0.64f;
        float headerRowHeight = 0.08f;

        if (tableFound) {
            List<Float> ys = new ArrayList<>();
            for (BoxObs a : foundAnchors) ys.add(a.midY());
            Collections.sort(ys);
            headerRowMidY = ys.get(ys.size() / 2);

            float maxY = 0f;
            float sumH = 0f;
            int cnt = 0;
            for (BoxObs a : foundAnchors) {
                if (Math.abs(a.midY() - headerRowMidY) < 0.12f) {
                    if (a.maxY > maxY) maxY = a.maxY;
                    sumH += a.height();
                    cnt++;
                }
            }
            if (cnt > 0) {
                headerRowMaxY = maxY;
                headerRowHeight = Math.max(0.05f, sumH / cnt);
            }
        }

        // Sütun merkezlerini doğrusal interpolasyonla hesapla
        float[] colCenters = new float[totalCols];
        float leftEdge = 0.025f;
        float rightEdge = 0.975f;

        List<Map.Entry<Integer, BoxObs>> validIndexed = new ArrayList<>();
        for (Map.Entry<Integer, BoxObs> entry : colAnchors.entrySet()) {
            if (Math.abs(entry.getValue().midY() - headerRowMidY) < 0.12f) {
                validIndexed.add(entry);
            }
        }
        Collections.sort(validIndexed, Comparator.comparingInt(Map.Entry::getKey));

        if (validIndexed.size() >= 2) {
            Map.Entry<Integer, BoxObs> first = validIndexed.get(0);
            Map.Entry<Integer, BoxObs> last = validIndexed.get(validIndexed.size() - 1);
            if (last.getKey() > first.getKey()) {
                float stepX = (last.getValue().midX() - first.getValue().midX())
                    / (float) (last.getKey() - first.getKey());
                for (int i = 0; i < totalCols; i++) {
                    BoxObs exact = colAnchors.get(i);
                    if (exact != null && Math.abs(exact.midY() - headerRowMidY) < 0.12f) {
                        colCenters[i] = exact.midX();
                    } else {
                        colCenters[i] = first.getValue().midX() + (i - first.getKey()) * stepX;
                    }
                }
                leftEdge = Math.max(0f, colCenters[0] - stepX * 0.5f);
                rightEdge = Math.min(1f, colCenters[totalCols - 1] + stepX * 0.5f);
            }
        } else {
            float stepX = (rightEdge - leftEdge) / (float) totalCols;
            for (int i = 0; i < totalCols; i++) {
                colCenters[i] = leftEdge + (i + 0.5f) * stepX;
            }
        }

        float cellTopNorm = Math.min(0.92f, headerRowMaxY + headerRowHeight * 0.15f);
        float cellBotNorm = Math.min(0.99f, Math.max(cellTopNorm + 0.16f, cellTopNorm + headerRowHeight * 3.2f));

        // Pass 2: Her puan kutusunu ayrı kırp, kontrast artır ve ML Kit ile oku
        JSArray rawScores = new JSArray();
        String writtenTotalText = null;
        float confSum = 0f;
        int confCount = 0;
        boolean readAnyScore = false;

        for (int i = 0; i < totalCols; i++) {
            float x0 = (i == 0) ? leftEdge : (colCenters[i - 1] + colCenters[i]) * 0.5f;
            float x1 = (i == totalCols - 1) ? rightEdge : (colCenters[i] + colCenters[i + 1]) * 0.5f;
            x0 = Math.max(0f, x0);
            x1 = Math.min(1f, x1);

            float cellW = x1 - x0;
            float insetX = cellW * 0.07f;
            int rx = Math.max(0, Math.round((x0 + insetX) * imgW));
            int ry = Math.max(0, Math.round(cellTopNorm * imgH));
            int rw = Math.min(imgW - rx, Math.max(10, Math.round((cellW - insetX * 2f) * imgW)));
            int rh = Math.min(imgH - ry, Math.max(10, Math.round((cellBotNorm - cellTopNorm) * imgH)));

            String cellVal = null;
            float cellConf = 0f;

            // Kırpılmış yüksek kontrastlı kutu okuması
            Bitmap cellBmp = cropAndEnhanceCell(bitmap, rx, ry, rw, rh);
            if (cellBmp != null) {
                try {
                    Text cellText = Tasks.await(tr.process(InputImage.fromBitmap(cellBmp, 0)));
                    for (Text.TextBlock b : cellText.getTextBlocks()) {
                        for (Text.Line l : b.getLines()) {
                            String parsed = parseScoreCellText(l.getText());
                            if (parsed != null) {
                                cellVal = parsed;
                                cellConf = l.getConfidence() > 0 ? l.getConfidence() : 0.78f;
                                break;
                            }
                        }
                        if (cellVal != null) break;
                    }
                } finally {
                    cellBmp.recycle();
                }
            }

            // Pass 1 uzamsal yedek (kırpmada kaçtıysa)
            if (cellVal == null) {
                for (BoxObs o : wordObs) {
                    if (o.midX() >= x0 && o.midX() <= x1 && o.midY() >= headerRowMaxY && o.midY() <= cellBotNorm + 0.05f) {
                        String parsed = parseScoreCellText(o.text);
                        if (parsed != null) {
                            cellVal = parsed;
                            cellConf = o.confidence;
                            break;
                        }
                    }
                }
            }

            if (i < questionCount) {
                if (cellVal != null) {
                    rawScores.put(cellVal);
                    confSum += cellConf;
                    confCount++;
                    readAnyScore = true;
                } else {
                    rawScores.put("0");
                }
            } else {
                if (cellVal != null) {
                    writtenTotalText = cellVal;
                    confSum += cellConf;
                    confCount++;
                }
            }
        }

        // Üst bilgi satırından Ad Soyad, Sınıf/Şube, Öğrenci No çıkarımı
        float tableTopY = tableFound ? Math.max(0.20f, headerRowMidY - headerRowHeight * 2.5f) : 0.45f;
        String[] headerInfo = extractHeaderFields(lineObs, tableTopY);

        float avgConf = confCount > 0 ? (confSum / confCount) : 0f;
        String guven = "orta";
        if (tableFound && readAnyScore && avgConf >= 0.70f) {
            guven = "yuksek";
        } else if (!tableFound || !readAnyScore || avgConf < 0.45f) {
            guven = "dusuk";
        }

        StringBuilder notes = new StringBuilder();
        if (!tableFound) {
            notes.append("S1..S").append(questionCount).append(" başlıkları tam seçilemedi; tahmini kolonlardan okundu. ");
        }
        if (!readAnyScore) {
            notes.append("Puan kutularında okunabilir rakam bulunamadı. ");
        }
        notes.append("Android ML Kit ile çevrimdışı okundu (")
            .append(foundAnchors.size()).append("/").append(totalCols).append(" sütun başlığı).");

        JSObject out = new JSObject();
        out.put("studentNo", headerInfo[2]);
        out.put("fullName", headerInfo[0]);
        out.put("section", headerInfo[1]);
        out.put("matchedNoHint", "");
        out.put("rawScores", rawScores);
        if (writtenTotalText != null) {
            out.put("rawWrittenTotal", writtenTotalText);
        } else {
            out.put("rawWrittenTotal", JSObject.NULL);
        }
        out.put("hadCorrection", false);
        out.put("aiConfidence", guven);
        out.put("notes", notes.toString().trim());
        out.put("engine", "android_mlkit");
        out.put("anchorsFound", foundAnchors.size());
        return out;
    }

    private Bitmap cropAndEnhanceCell(Bitmap src, int x, int y, int w, int h) {
        if (w < 8 || h < 8 || x + w > src.getWidth() || y + h > src.getHeight()) return null;
        Bitmap cropped = Bitmap.createBitmap(src, x, y, w, h);
        float scale = Math.max(1.0f, Math.min(3.0f, 128.0f / (float) h));
        int pad = 26;
        int outW = Math.round(w * scale) + pad * 2;
        int outH = Math.round(h * scale) + pad * 2;

        Bitmap out = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        canvas.drawColor(Color.WHITE);

        // Gri ton + yüksek kontrast (mavi/kırmızı kalem ve kurşun kalem rakamlarını netleştirir)
        ColorMatrix gray = new ColorMatrix();
        gray.setSaturation(0f);
        float c = 1.45f;
        float t = (-0.5f * c + 0.5f) * 255f;
        ColorMatrix contrast = new ColorMatrix(new float[] {
            c, 0, 0, 0, t,
            0, c, 0, 0, t,
            0, 0, c, 0, t,
            0, 0, 0, 1, 0
        });
        gray.postConcat(contrast);

        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        paint.setColorFilter(new ColorMatrixColorFilter(gray));
        canvas.drawBitmap(
            cropped,
            new Rect(0, 0, w, h),
            new Rect(pad, pad, outW - pad, outH - pad),
            paint
        );
        cropped.recycle();
        return out;
    }

    private String[] extractHeaderFields(List<BoxObs> lineObs, float tableTopY) {
        List<BoxObs> headerObs = new ArrayList<>();
        for (BoxObs o : lineObs) {
            if (o.midY() < tableTopY) headerObs.add(o);
        }
        Collections.sort(headerObs, (a, b) -> {
            if (Math.abs(a.midY() - b.midY()) < 0.03f) return Float.compare(a.minX, b.minX);
            return Float.compare(a.midY(), b.midY());
        });

        String name = "";
        String section = "";
        String studentNo = "";

        BoxObs nameAnchor = null;
        BoxObs secAnchor = null;
        BoxObs noAnchor = null;

        for (BoxObs o : headerObs) {
            String n = normalizeTR(o.text);
            if (nameAnchor == null && (n.contains("adivesoyad") || n.contains("adisoyad") || n.contains("adsoyad"))) {
                nameAnchor = o;
            } else if (secAnchor == null && (n.contains("sinifi") || n.contains("subesi") || n.contains("sinifsube"))) {
                secAnchor = o;
            } else if (noAnchor == null && (n.contains("ogrencinumara") || n.contains("okulno") || n.contains("ogrencino") || n.contains("numarasi"))) {
                noAnchor = o;
            }
        }

        if (nameAnchor != null) {
            int col = nameAnchor.text.indexOf(':');
            if (col >= 0) {
                String after = cleanHeaderVal(nameAnchor.text.substring(col + 1));
                if (after.length() >= 2) name = after;
            }
            if (name.isEmpty()) {
                float limitX = secAnchor != null ? secAnchor.minX : (noAnchor != null ? noAnchor.minX : 0.56f);
                StringBuilder sb = new StringBuilder();
                for (BoxObs o : headerObs) {
                    if (o != nameAnchor && o.minX >= nameAnchor.maxX - 0.02f && o.maxX <= limitX + 0.03f
                        && Math.abs(o.midY() - nameAnchor.midY()) < 0.09f) {
                        sb.append(o.text).append(' ');
                    }
                }
                name = cleanHeaderVal(sb.toString());
            }
        }

        if (secAnchor != null) {
            int col = secAnchor.text.indexOf(':');
            if (col >= 0) {
                String after = cleanHeaderVal(secAnchor.text.substring(col + 1));
                if (!after.isEmpty()) section = after;
            }
            if (section.isEmpty()) {
                float limitX = noAnchor != null ? noAnchor.minX : 0.78f;
                StringBuilder sb = new StringBuilder();
                for (BoxObs o : headerObs) {
                    if (o != secAnchor && o.minX >= secAnchor.maxX - 0.02f && o.maxX <= limitX + 0.03f
                        && Math.abs(o.midY() - secAnchor.midY()) < 0.09f) {
                        sb.append(o.text).append(' ');
                    }
                }
                section = cleanHeaderVal(sb.toString());
            }
        }

        if (noAnchor != null) {
            int col = noAnchor.text.indexOf(':');
            if (col >= 0) {
                String after = cleanDigits(noAnchor.text.substring(col + 1));
                if (!after.isEmpty()) studentNo = after;
            }
            if (studentNo.isEmpty()) {
                StringBuilder sb = new StringBuilder();
                for (BoxObs o : headerObs) {
                    if (o != noAnchor && o.minX >= noAnchor.maxX - 0.02f
                        && Math.abs(o.midY() - noAnchor.midY()) < 0.09f) {
                        sb.append(o.text).append(' ');
                    }
                }
                studentNo = cleanDigits(sb.toString());
            }
        }

        // Yedek regex çıkarımları
        StringBuilder full = new StringBuilder();
        for (BoxObs o : headerObs) full.append(o.text).append("  ");
        if (section.isEmpty()) {
            Matcher m = Pattern.compile("\\b(9|10|11|12|5|6|7|8)\\s*[-/]?\\s*[A-ZÇĞİÖŞÜ]\\b").matcher(full.toString());
            if (m.find()) section = m.group().replace(" ", "");
        }
        if (studentNo.isEmpty()) {
            for (int i = headerObs.size() - 1; i >= 0; i--) {
                BoxObs o = headerObs.get(i);
                String d = cleanDigits(o.text);
                if (o.minX > 0.6f && d.length() >= 2 && d.length() <= 6) {
                    studentNo = d;
                    break;
                }
            }
        }

        return new String[] { name, section, studentNo };
    }

    private String cleanHeaderVal(String v) {
        return v.replace('_', ' ')
            .replace('…', ' ')
            .replace(':', ' ')
            .replaceAll("\\s+", " ")
            .trim();
    }

    private String normalizeTR(String s) {
        if (s == null) return "";
        return s.toLowerCase(new Locale("tr", "TR"))
            .replace('ı', 'i')
            .replace('ğ', 'g')
            .replace('ü', 'u')
            .replace('ş', 's')
            .replace('ö', 'o')
            .replace('ç', 'c')
            .replaceAll("[^a-z0-9]", "");
    }

    private String cleanDigits(String s) {
        if (s == null) return "";
        String mapped = s.replace('O', '0')
            .replace('o', '0')
            .replace('D', '0')
            .replace('I', '1')
            .replace('l', '1')
            .replace('|', '1')
            .replace('S', '5')
            .replace('B', '8');
        return mapped.replaceAll("[^0-9]", "");
    }

    private String parseScoreCellText(String raw) {
        if (raw == null) return null;
        String t = raw.trim();
        if (t.isEmpty()) return null;
        if (t.equals("-") || t.equals("—") || t.equals("/") || t.equalsIgnoreCase("x")) {
            return "0";
        }
        String digits = cleanDigits(t);
        if (digits.isEmpty() || digits.length() > 3) return null;
        try {
            return String.valueOf(Integer.parseInt(digits));
        } catch (NumberFormatException e) {
            return null;
        }
    }
}
