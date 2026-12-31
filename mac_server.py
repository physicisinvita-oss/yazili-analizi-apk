#!/usr/bin/env python3
"""
Yazılı Puan Okuyucu & MEB Analiz — Yerel Mac Sunucusu + Apple Vision OCR Köprüsü.
- www/ klasörünü http://localhost:8770 adresinde sunar.
- /api/mac-vision/status ve /api/mac-vision/read uç noktaları ile
  hiçbir API anahtarı veya internet gerektirmeden macOS Apple Vision OCR çalıştırır.
"""

import base64
import json
import mimetypes
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse

ROOT = os.path.dirname(os.path.abspath(__file__))
WWW_DIR = os.path.join(ROOT, "www")
VISION_BIN = os.path.join(ROOT, "mac_ocr", "vision_ocr")
PORT = int(os.environ.get("PORT", "8770"))

mimetypes.add_type("application/manifest+json", ".webmanifest")
mimetypes.add_type("application/javascript", ".js")
mimetypes.add_type("image/svg+xml", ".svg")


def vision_ready():
    return os.path.isfile(VISION_BIN) and os.access(VISION_BIN, os.X_OK)


class AppHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WWW_DIR, **kwargs)

    def log_message(self, format, *args):
        sys.stdout.write("[MacSunucu] " + (format % args) + "\n")
        sys.stdout.flush()

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, status_code, payload):
        raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/mac-vision/status":
            self.send_json(200, {
                "available": vision_ready(),
                "engine": "mac_apple_vision",
                "label": "Mac Apple Vision (Ücretsiz / API Anahtarsız)",
            })
            return
        super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/vertex-proxy":
            self.handle_vertex_proxy()
            return
        if path != "/api/mac-vision/read":
            self.send_json(404, {"error": "Bilinmeyen uç nokta"})
            return

        if not vision_ready():
            self.send_json(503, {"error": "Mac Apple Vision aracı derlenmemiş (mac_ocr/vision_ocr bulunamadı)."})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length)
            data = json.loads(body.decode("utf-8"))
            data_url = str(data.get("imageDataUrl", ""))
            q_count = int(data.get("questionCount", 6))
            q_count = max(4, min(12, q_count))

            if "," not in data_url:
                self.send_json(400, {"error": "Geçersiz görsel verisi."})
                return
            header_part, b64_part = data_url.split(",", 1)
            suffix = ".png" if "png" in header_part.lower() else ".jpg"
            img_bytes = base64.b64decode(b64_part)

            tmp_path = None
            try:
                with tempfile.NamedTemporaryFile(delete=False, suffix=suffix) as tf:
                    tf.write(img_bytes)
                    tmp_path = tf.name

                proc = subprocess.run(
                    [VISION_BIN, tmp_path, str(q_count)],
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
                if proc.returncode != 0:
                    err_msg = proc.stderr.strip() or proc.stdout.strip() or "Apple Vision okuma hatası."
                    self.send_json(500, {"error": err_msg})
                    return

                result = json.loads(proc.stdout.strip())
                self.send_json(200, result)
            finally:
                if tmp_path and os.path.exists(tmp_path):
                    try:
                        os.remove(tmp_path)
                    except OSError:
                        pass
        except Exception as exc:
            self.send_json(500, {"error": f"Mac Vision işleme hatası: {exc}"})

    def handle_vertex_proxy(self):
        """Yalnızca izinli AI API adresleri (NVIDIA NIM / OpenRouter / Google) için CORS köprüsü."""
        try:
            length = int(self.headers.get("Content-Length", "0"))
            body = json.loads(self.rfile.read(length).decode("utf-8"))
            target_url = str(body.get("url", ""))
            req_method = "GET" if str(body.get("method", "POST")).upper() == "GET" else "POST"
            payload = body.get("payload", {})
            extra_headers = body.get("headers") or {}
            parsed = urlparse(target_url)
            if parsed.scheme != "https" or parsed.hostname not in (
                "aiplatform.googleapis.com",
                "generativelanguage.googleapis.com",
                "integrate.api.nvidia.com",
                "openrouter.ai",
            ):
                self.send_json(403, {"error": "İzin verilmeyen hedef adres."})
                return

            req_headers = {"Accept": "application/json"}
            if req_method == "POST":
                req_headers["Content-Type"] = "application/json"
            if isinstance(extra_headers, dict):
                for k, v in extra_headers.items():
                    if str(k).lower() in ("authorization", "x-goog-api-key", "http-referer", "x-title"):
                        req_headers[str(k)] = str(v)

            req = urllib.request.Request(
                target_url,
                data=json.dumps(payload).encode("utf-8") if req_method == "POST" else None,
                headers=req_headers,
                method=req_method,
            )
            try:
                with urllib.request.urlopen(req, timeout=30) as resp:
                    raw = resp.read()
                    self.send_response(resp.status)
                    self.send_header("Content-Type", "application/json; charset=utf-8")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
            except urllib.error.HTTPError as he:
                raw = he.read()
                self.send_response(he.code)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
        except Exception as exc:
            self.send_json(502, {"error": f"Proxy bağlantı hatası: {exc}"})


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), AppHandler)
    print("============================================================")
    print("  Yazılı Puan Okuyucu & MEB Analiz — Mac Yerel Sunucusu")
    print(f"  Adres        : http://localhost:{PORT}")
    print(f"  Apple Vision : {'HAZIR (API Anahtarsız)' if vision_ready() else 'BULUNAMADI'}")
    print("  Kapatmak için pencereyi kapatın veya Ctrl+C basın.")
    print("============================================================")
    sys.stdout.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nSunucu durduruldu.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
