#!/usr/bin/env python3
"""
Yazılı Puan Okuyucu & MEB Analiz PWA — Tam Otomatik Doğrulama Paketi.
Kontroller:
1. Tüm JS dosyalarında sözdizimi (macOS jsc) kontrolü.
2. Çekirdek JS birim testleri (eşleştirici, sağlama, analiz, CSV/e-Okul, .xlsx üretimi).
3. Üretilen .xlsx dosyasının ZIP bütünlüğü + tüm iç XML dosyalarının ElementTree & xmllint doğrulaması.
4. index.html <-> app.js DOM ID bütünlüğü kontrolü.
5. manifest.webmanifest ve sw.js içindeki tüm dosya yollarının diskte varlık kontrolü.
6. SVG (icon.svg) xmllint doğrulaması + 0 <marker> / 0 U+20D7 hijyen kontrolü.
"""

import json
import os
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
WWW = os.path.join(ROOT, "www")
JSC = "/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc"

errors = []

def ok(msg):
    print(f"  [OK] {msg}")

def fail(msg):
    print(f"  [HATA] {msg}")
    errors.append(msg)

print("=== 1. JS Sözdizimi Kontrolü (jsc) ===")
js_files = []
for dirpath, _, filenames in os.walk(WWW):
    for fn in sorted(filenames):
        if fn.endswith(".js") or fn.endswith(".mjs"):
            js_files.append(os.path.join(dirpath, fn))

for path in js_files:
    rel = os.path.relpath(path, ROOT)
    # sw.js klasik script, www/js/*.js ES module
    is_mod = "/js/" in path
    if is_mod:
        expr = f"const src = readFile({json.dumps(rel)}); checkModuleSyntax(src); print('SYNTAX_OK');"
    else:
        expr = f"checkSyntax({json.dumps(rel)}); print('SYNTAX_OK');"
    res = subprocess.run([JSC, "-e", expr], cwd=ROOT, capture_output=True, text=True)
    if res.returncode == 0 and "SYNTAX_OK" in res.stdout:
        ok(f"Sözdizimi temiz: {rel}")
    else:
        fail(f"Sözdizimi hatası ({rel}): {res.stderr.strip() or res.stdout.strip()}")

print("\n=== 2. Çekirdek JS Birim Testleri & .xlsx Üretimi ===")
res = subprocess.run([JSC, "-m", "tests/run_js_tests.mjs"], cwd=ROOT, capture_output=True, text=True)
if res.returncode != 0:
    fail(f"JS birim testleri başarısız:\n{res.stdout}\n{res.stderr}")
    xlsx_bytes = None
else:
    lines = res.stdout.splitlines()
    if "JS_UNIT_TESTS_PASSED" in lines:
        ok("Eşleştirici, Sağlama (Checksum), Analiz ve e-Okul CSV testleri geçti")
    else:
        fail("JS_UNIT_TESTS_PASSED işareti alınamadı")
    hex_line = next((ln for ln in lines if ln.startswith("XLSX_HEX:")), None)
    xlsx_bytes = bytes.fromhex(hex_line.split("XLSX_HEX:", 1)[1]) if hex_line else None

print("\n=== 3. Üretilen MEB .xlsx ZIP + XML + xmllint Doğrulaması ===")
if xlsx_bytes:
    with tempfile.TemporaryDirectory() as td:
        xlsx_path = os.path.join(td, "meb_analiz_test.xlsx")
        with open(xlsx_path, "wb") as f:
            f.write(xlsx_bytes)
        with zipfile.ZipFile(xlsx_path, "r") as zf:
            bad = zf.testzip()
            if bad is None:
                ok(f"ZIP bütünlüğü geçerli ({len(xlsx_bytes)} bayt, {len(zf.namelist())} dosya)")
            else:
                fail(f"Bozuk ZIP girdisi: {bad}")

            names = zf.namelist()
            required = [
                "[Content_Types].xml",
                "_rels/.rels",
                "xl/workbook.xml",
                "xl/_rels/workbook.xml.rels",
                "xl/styles.xml",
                "xl/worksheets/sheet1.xml",
                "xl/worksheets/sheet2.xml",
                "xl/worksheets/sheet3.xml",
                "xl/worksheets/sheet4.xml",
            ]
            for req in required:
                if req not in names:
                    fail(f".xlsx içinde eksik parça: {req}")
            if all(r in names for r in required):
                ok("4 sekmeli MEB Excel yapısı eksiksiz (Ogrenci, Soru, Dagilim+eOkul, Sube)")

            # Her XML'i hem ElementTree hem xmllint ile doğrula
            xml_ok_count = 0
            for nm in names:
                raw = zf.read(nm)
                try:
                    ET.fromstring(raw)
                except ET.ParseError as e:
                    fail(f"ElementTree hatası ({nm}): {e}")
                    continue
                tmp_xml = os.path.join(td, nm.replace("/", "_"))
                with open(tmp_xml, "wb") as xf:
                    xf.write(raw)
                xl_res = subprocess.run(["xmllint", "--noout", tmp_xml], capture_output=True, text=True)
                if xl_res.returncode != 0:
                    fail(f"xmllint hatası ({nm}): {xl_res.stderr.strip()}")
                else:
                    xml_ok_count += 1
            ok(f"Tüm {xml_ok_count} iç XML dosyası ElementTree + xmllint --noout geçti")

            # Formül ve 'G' kontrolü
            s1_txt = zf.read("xl/worksheets/sheet1.xml").decode("utf-8")
            s2_txt = zf.read("xl/worksheets/sheet2.xml").decode("utf-8")
            s3_txt = zf.read("xl/worksheets/sheet3.xml").decode("utf-8")
            for formula_token, label in [
                ("SUM(", "Sayfa 1 SUM formülü"),
                ("AVERAGE(", "Sayfa 1 AVERAGE formülü"),
                ("Girmedi", "Sayfa 1 Girmedi (G) işareti"),
            ]:
                if formula_token in s1_txt:
                    ok(f"{label} doğrulandı")
                else:
                    fail(f"{label} bulunamadı")
            if "COUNTIF(" in s2_txt and "Telafi Gerekli" in s2_txt and "En Zor Soru:" in s2_txt and 'fitToPage="1"' in s2_txt:
                ok("Sayfa 2 Soru Analizi COUNTIF, En Zor/Başarılı özet ve A4 fitToPage doğrulandı")
            else:
                fail("Sayfa 2 formül/uyarı/fitToPage eksik")
            if "COUNTIFS(" in s3_txt:
                ok("Sayfa 3 Not Dağılımı COUNTIFS formülü doğrulandı")
            else:
                fail("Sayfa 3 COUNTIFS eksik")

print("\n=== 4. index.html <-> app.js DOM ID Bütünlüğü ===")
with open(os.path.join(WWW, "index.html"), "r", encoding="utf-8") as f:
    html_text = f.read()
with open(os.path.join(WWW, "js", "app.js"), "r", encoding="utf-8") as f:
    app_text = f.read()

html_ids = set(re.findall(r'\bid="([^"]+)"', html_text))
dynamic_ids = set(re.findall(r'id="([^"]+)"', app_text))
all_defined_ids = html_ids | dynamic_ids
used_ids = set(re.findall(r"\$\('([^']+)'\)", app_text))
missing_ids = sorted(used_ids - all_defined_ids)
if not missing_ids:
    ok(f"app.js içindeki tüm {len(used_ids)} DOM ID'si tanımlı")
else:
    fail(f"index.html içinde eksik DOM ID'leri: {missing_ids}")

print("\n=== 5. PWA Manifest & Service Worker Varlık Kontrolü ===")
with open(os.path.join(WWW, "manifest.webmanifest"), "r", encoding="utf-8") as f:
    manifest = json.load(f)
for ic in manifest.get("icons", []):
    p = os.path.normpath(os.path.join(WWW, ic["src"]))
    if os.path.isfile(p):
        ok(f"Manifest ikonu mevcut: {ic['src']}")
    else:
        fail(f"Manifest ikonu eksik: {ic['src']}")

with open(os.path.join(WWW, "sw.js"), "r", encoding="utf-8") as f:
    sw_text = f.read()
sw_assets = re.findall(r"'(\./[^']*)'", sw_text)
missing_assets = []
for asset in sw_assets:
    if asset == "./":
        continue
    p = os.path.normpath(os.path.join(WWW, asset))
    if not os.path.isfile(p):
        missing_assets.append(asset)
if not missing_assets:
    ok(f"sw.js içindeki tüm {len(sw_assets)} önbellek varlığı diskte mevcut")
else:
    fail(f"sw.js eksik varlıklar: {missing_assets}")

print("\n=== 6. SVG ve Kod Hijyeni (xmllint, 0 <marker>, 0 U+20D7) ===")
svg_path = os.path.join(WWW, "icons", "icon.svg")
svg_res = subprocess.run(["xmllint", "--noout", svg_path], capture_output=True, text=True)
if svg_res.returncode == 0:
    ok("icons/icon.svg xmllint --noout geçti")
else:
    fail(f"icons/icon.svg XML hatası: {svg_res.stderr.strip()}")

bad_marker = []
bad_vec = []
for dirpath, _, filenames in os.walk(WWW):
    for fn in filenames:
        if fn.endswith((".html", ".css", ".js", ".svg", ".webmanifest")):
            p = os.path.join(dirpath, fn)
            with open(p, "r", encoding="utf-8") as f:
                content = f.read()
            if "<marker" in content:
                bad_marker.append(os.path.relpath(p, ROOT))
            if "\u20d7" in content:
                bad_vec.append(os.path.relpath(p, ROOT))
if not bad_marker and not bad_vec:
    ok("0 <marker> ve 0 U+20D7 doğrulandı")
else:
    fail(f"Hijyen hatası: marker={bad_marker}, u20d7={bad_vec}")

print("\n==========================================")
if errors:
    print(f"BAŞARISIZ: {len(errors)} hata bulundu.")
    sys.exit(1)
else:
    print("TÜM DOĞRULAMALAR SIFIR HATA İLE GEÇTİ!")
    sys.exit(0)
