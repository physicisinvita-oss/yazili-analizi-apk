# Yazılı Puan Okuyucu & MEB Analiz — Kurulum ve Kullanım Rehberi

Bu proje **üç farklı ortamda** aynı veri yapısıyla çalışacak şekilde hazırlanmıştır:
1. **Android Çevrimdışı APK (Önerilen — %100 İnternetsiz & API Anahtarsız):** Google ML Kit cihaz içi OCR modeli APK'nın içine gömülüdür; uçak modunda bile kağıt okur ve MEB `.xlsx` raporunu `İndirilenler/YaziliPuanAnaliz/` klasörüne kaydedip paylaşır.
2. **Mac Bilgisayar (%100 İnternetsiz & API Anahtarsız):** `baslat_yerel.command` ile açıldığında yerleşik macOS Apple Vision motoru otomatik devreye girer.
3. **Web / PWA (iPhone veya Android Tarayıcı):** `www/` klasörünü Netlify Drop / GitHub Pages'e sürükleyip Gemini Vision (`AIza...` veya `AQ....`) ile kullanabilirsiniz.

---

## 1. Android Çevrimdışı `.apk` Oluşturma (Android Studio Gerekmeden — 2 Dakika)

### Seçenek A — GitHub Actions ile Otomatik APK Derleme (En Kolay)
1. `YaziliPuanAnalizPWA` klasörünün **tamamını** (`.github/`, `android_native/`, `scripts/`, `www/`, `package.json`, `capacitor.config.json`) yeni bir GitHub deposuna yükleyin (`main` dalına).
2. GitHub'da **Actions → Build Offline Android APK → Run workflow** butonuna basın *(push yapınca da otomatik başlar)*.
3. Yaklaşık 2–3 dakika sonra işlem bitince sayfanın altındaki **Artifacts** bölümünden **`YaziliPuanAnaliz-Cevrimdisi-Android-APK`** dosyasını indirin.
4. ZIP içinden çıkan `app-debug.apk` dosyasını Android telefonunuza gönderip kurun *(Bilinmeyen kaynaklara bir kez izin verin)*.
5. Uygulamayı açtığınızda üstte yeşil **`Android ML Kit aktif (Çevrimdışı / API anahtarsız)`** yazısını göreceksiniz — internetsiz olarak hemen kağıt okuyabilirsiniz!

### Seçenek B — Kendi Bilgisayarınızda APK Derleme (Node.js 20 + Java 17 + Android SDK varsa)
```bash
cd YaziliPuanAnalizPWA
npm install
npm run android:init
npm run android:apk
```
Üretilen APK: `android/app/build/outputs/apk/debug/app-debug.apk`

> **Zümre / Arkadaş Paylaşımı (En Yüksek Doğruluk — Ücretsiz Gemini):**
> - Uygulama varsayılan olarak en yüksek el yazısı doğruluğunu veren **Gemini Vision** motorunu kullanır; toplu okumada ücretsiz dakikalık kota (`429`) gelirse geri sayımla otomatik bekleyip kaldığı kağıttan devam eder.
> - Arkadaşınız ücretsiz `@gmail.com` hesabıyla **https://aistudio.google.com/apikey** adresinden kredi kartı olmadan 30 saniyede kendi **`AIza...`** anahtarını alıp **Ayarlar** kutusuna yapıştırabilir.
> - İsterseniz **Ayarlar → KVKK Gizlilik Modu** ile yapay zekâya öğrenci ad-soyadı göndermeden yalnızca **Öğrenci No + Puanlar** ile okuyabilirsiniz.
> - İnternet olmadığında isteğe bağlı olarak **Ayarlar → Okuma Motoru** üzerinden cihaz içi çevrimdışı yedek (Android ML Kit / Mac Apple Vision) seçilebilir.

---

## 2. Mac Bilgisayarda Çevrimdışı Kullanım

- `baslat_yerel.command` dosyasına çift tıklayın → `http://localhost:8770` adresinde açılır.
- **Mac Apple Vision OCR motoru (`mac_ocr/vision_ocr`)** otomatik algılanır; API anahtarı veya internet olmadan doğrudan okur.

---

## 3. Tarayıcıdan Mobil PWA Olarak Kurulum (30 Saniye — Netlify Drop)

1. Bilgisayarda **https://app.netlify.com/drop** adresini açın.
2. Yalnızca `YaziliPuanAnalizPWA/www` klasörünü sayfaya sürükleyip bırakın.
3. Oluşan `https://...netlify.app` linkini telefonunuzda açıp **Ana Ekrana Ekle**'ye dokunun.
4. **Ayarlar** ekranından Google AI Studio (`aistudio.google.com/apikey`) anahtarınızı girip **Bağlantıyı Test Et** butonuna basın.

---

## 4. Adım Adım Sınav Okuma & MEB Excel Çıktısı

1. **Sınav & Soru Şablonu (`Sınavlar` sekmesi):** Okul, ders, dönem, öğretmen, soru sayısı (`4–12`), her sorunun tam puanı ve isteğe bağlı MEB kazanımlarını girin.
2. **Öğrenci Listesi Yükleme (`Liste` → `+ Excel Yükle`):** e-Okul `.xlsx`, `.xls` veya `.csv` listenizi seçin; açılan pencerede **Başlık Satırı** ve `A, B, C...` sütun harflerini (altındaki ham Excel önizlemesiyle) kontrol edip içe aktarın. Birden fazla şube (`9-A`, `9-B`...) ekleyebilirsiniz.
3. **Kağıt Okutma (`Oku` sekmesi):**
   - Puan çizelgesini yeşil çerçeveye hizalayıp çekim tuşuna basın (veya **Galeri**'den toplu fotoğraf seçin).
   - `S1 + ... + Sn = TOPLAM` ve öğrenci eşleşmesi %100 tutarsa bip + titreşimle **otomatik kaydedilir**.
   - `TOPLAM` kutusu boşsa otomatik toplayıp kırpılmış fotoğrafla **1-tık onay** gösterir.
   - Uyuşmazlık / belirsizlik varsa ilgili kutuyu kırmızı işaretleyip kırpılmış fotoğraf üstünde 1 saniyede düzeltmenizi sağlar.
   - Gelmeyen öğrencileri `Liste` sekmesinden tek tıkla **`G`** veya **"Kalanları 'G' İşaretle"** ile işaretleyin (ortalamaya katılmaz).
4. **MEB Analiz Excel İndir (`Analiz` sekmesi):**
   - Android APK'da doğrudan **`İndirilenler/YaziliPuanAnaliz/`** klasörüne kaydeder ve WhatsApp / Excel / Drive paylaşım menüsünü açar.
   - Üretilen `.xlsx` 3–4 sekmelidir: `Ogrenci Puanlari`, `Soru Analizi` (%50 altı kırmızı *Telafi Gerekli* uyarılı), `Not Dagilimi ve e-Okul` ve çok şubeli sınavlarda `Sube Karsilastirma`.
