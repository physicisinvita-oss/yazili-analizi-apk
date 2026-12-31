#!/usr/bin/env node
/**
 * Capacitor Android platformu oluşturulduktan sonra yerel çevrimdışı Google ML Kit
 * OCR eklentisini, kamera izinlerini ve FileProvider önbellek yolunu otomatik kurar.
 * Hem GitHub Actions APK derlemesinde hem yerel Android derlemesinde güvenle tekrar çalıştırılabilir.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const ANDROID_APP = path.join(ROOT, 'android', 'app');
const JAVA_PKG_DIR = path.join(ANDROID_APP, 'src', 'main', 'java', 'com', 'egitim', 'yazilipuananaliz');
const NATIVE_SRC_DIR = path.join(ROOT, 'android_native');

if (!fs.existsSync(ANDROID_APP)) {
  console.error('android/ klasörü bulunamadı. Önce "npx cap add android" çalıştırın.');
  process.exit(1);
}

// 1. Java eklenti dosyalarını kopyala
fs.mkdirSync(JAVA_PKG_DIR, { recursive: true });
for (const file of ['MainActivity.java', 'ExamOcrPlugin.java']) {
  const src = path.join(NATIVE_SRC_DIR, file);
  const dst = path.join(JAVA_PKG_DIR, file);
  fs.copyFileSync(src, dst);
  console.log(`[AndroidKurulum] Kopyalandı: ${path.relative(ROOT, dst)}`);
}

// 2. android/app/build.gradle içine gömülü çevrimdışı ML Kit bağımlılığını ekle
const buildGradlePath = path.join(ANDROID_APP, 'build.gradle');
let gradle = fs.readFileSync(buildGradlePath, 'utf8');
const mlkitDep = "implementation 'com.google.mlkit:text-recognition:16.0.1'";
if (!gradle.includes('com.google.mlkit:text-recognition')) {
  gradle = gradle.replace(/dependencies\s*\{/, (m) => `${m}\n    ${mlkitDep}`);
  fs.writeFileSync(buildGradlePath, gradle, 'utf8');
  console.log('[AndroidKurulum] build.gradle güncellendi: com.google.mlkit:text-recognition:16.0.1');
} else {
  console.log('[AndroidKurulum] build.gradle zaten ML Kit içeriyor.');
}

// 3. AndroidManifest.xml içine CAMERA izni ve donanım özelliği ekle
const manifestPath = path.join(ANDROID_APP, 'src', 'main', 'AndroidManifest.xml');
let manifest = fs.readFileSync(manifestPath, 'utf8');
const cameraPerm = '<uses-permission android:name="android.permission.CAMERA" />';
const cameraFeat = '<uses-feature android:name="android.hardware.camera" android:required="false" />';
let manifestChanged = false;
if (!manifest.includes('android.permission.CAMERA')) {
  manifest = manifest.replace('<application', `${cameraPerm}\n    ${cameraFeat}\n\n    <application`);
  manifestChanged = true;
}
if (manifestChanged) {
  fs.writeFileSync(manifestPath, manifest, 'utf8');
  console.log('[AndroidKurulum] AndroidManifest.xml güncellendi: CAMERA izni eklendi.');
} else {
  console.log('[AndroidKurulum] AndroidManifest.xml zaten CAMERA izni içeriyor.');
}

// 4. res/xml/file_paths.xml içine <cache-path> ve <external-files-path> garantile (Excel/JSON paylaşımı için)
const filePathsXml = path.join(ANDROID_APP, 'src', 'main', 'res', 'xml', 'file_paths.xml');
fs.mkdirSync(path.dirname(filePathsXml), { recursive: true });
let pathsContent = fs.existsSync(filePathsXml)
  ? fs.readFileSync(filePathsXml, 'utf8')
  : '<?xml version="1.0" encoding="utf-8"?>\n<paths xmlns:android="http://schemas.android.com/apk/res/android">\n</paths>\n';

let pathsChanged = false;
if (!pathsContent.includes('<cache-path')) {
  pathsContent = pathsContent.replace('</paths>', '    <cache-path name="shared_cache" path="." />\n</paths>');
  pathsChanged = true;
}
if (!pathsContent.includes('<external-files-path')) {
  pathsContent = pathsContent.replace('</paths>', '    <external-files-path name="my_ext_files" path="." />\n</paths>');
  pathsChanged = true;
}
if (pathsChanged || !fs.existsSync(filePathsXml)) {
  fs.writeFileSync(filePathsXml, pathsContent, 'utf8');
  console.log('[AndroidKurulum] res/xml/file_paths.xml güncellendi (Excel/JSON paylaşım izni).');
}

console.log('[AndroidKurulum] Tamamlandı.');
