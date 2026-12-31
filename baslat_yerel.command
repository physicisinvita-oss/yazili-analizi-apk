#!/bin/bash
cd "$(dirname "$0")"

# Apple Vision yerel aracı henüz derlenmediyse otomatik derle
if [ ! -x "./mac_ocr/vision_ocr" ] && [ -f "./mac_ocr/vision_ocr.swift" ]; then
  echo "Mac Apple Vision OCR motoru ilk kez derleniyor..."
  mkdir -p /tmp/swift_mod_cache
  swiftc -O -module-cache-path /tmp/swift_mod_cache "./mac_ocr/vision_ocr.swift" -o "./mac_ocr/vision_ocr" \
    -framework Vision -framework CoreGraphics -framework CoreImage -framework ImageIO
fi

PORT=8770
(sleep 1 && open "http://localhost:${PORT}") &
python3 ./mac_server.py
