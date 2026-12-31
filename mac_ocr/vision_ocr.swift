import Foundation
import Vision
import CoreGraphics
import ImageIO
import CoreImage

struct TextObs {
    let text: String
    let confidence: Float
    // Vision normalized coords: origin bottom-left (0..1)
    // We convert to top-left normalized coords: x in [0,1], y in [0,1] (0 = top, 1 = bottom)
    let minX: CGFloat
    let maxX: CGFloat
    let minY: CGFloat
    let maxY: CGFloat
    var midX: CGFloat { (minX + maxX) * 0.5 }
    var midY: CGFloat { (minY + maxY) * 0.5 }
    var width: CGFloat { maxX - minX }
    var height: CGFloat { maxY - minY }
}

func loadCGImage(from path: String) -> CGImage? {
    let url = URL(fileURLWithPath: path)
    if let ci = CIImage(contentsOf: url, options: [.applyOrientationProperty: true]) {
        let ctx = CIContext(options: [.useSoftwareRenderer: false])
        if let cg = ctx.createCGImage(ci, from: ci.extent) {
            return cg
        }
        let swCtx = CIContext(options: [.useSoftwareRenderer: true])
        if let cg = swCtx.createCGImage(ci, from: ci.extent) {
            return cg
        }
    }
    guard let src = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(src, 0, nil)
}

func recognizeText(in cgImage: CGImage, languages: [String], languageCorrection: Bool, customWords: [String] = [], includeWordBoxes: Bool = false) -> (lines: [TextObs], words: [TextObs], errorMsg: String?) {
    var lines: [TextObs] = []
    var words: [TextObs] = []
    let request = VNRecognizeTextRequest { req, _ in
        guard let obsList = req.results as? [VNRecognizedTextObservation] else { return }
        for obs in obsList {
            guard let top = obs.topCandidates(1).first else { continue }
            let str = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
            if str.isEmpty { continue }
            let box = obs.boundingBox
            let topY = 1.0 - (box.origin.y + box.size.height)
            let botY = 1.0 - box.origin.y
            lines.append(TextObs(
                text: str,
                confidence: top.confidence,
                minX: box.origin.x,
                maxX: box.origin.x + box.size.width,
                minY: topY,
                maxY: botY
            ))
            if includeWordBoxes {
                let raw = top.string
                var idx = raw.startIndex
                while idx < raw.endIndex {
                    while idx < raw.endIndex && raw[idx].isWhitespace { idx = raw.index(after: idx) }
                    if idx >= raw.endIndex { break }
                    var end = idx
                    while end < raw.endIndex && !raw[end].isWhitespace { end = raw.index(after: end) }
                    let token = String(raw[idx..<end])
                    if let rectObs = try? top.boundingBox(for: idx..<end) {
                        let wb = rectObs.boundingBox
                        words.append(TextObs(
                            text: token,
                            confidence: top.confidence,
                            minX: wb.origin.x,
                            maxX: wb.origin.x + wb.size.width,
                            minY: 1.0 - (wb.origin.y + wb.size.height),
                            maxY: 1.0 - wb.origin.y
                        ))
                    }
                    idx = end
                }
            }
        }
    }
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = languageCorrection
    if let supported = try? request.supportedRecognitionLanguages() {
        let filtered = languages.filter { supported.contains($0) }
        if !filtered.isEmpty {
            request.recognitionLanguages = filtered
        }
    }
    if !customWords.isEmpty {
        request.customWords = customWords
    }
    request.minimumTextHeight = 0.012

    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    do {
        try handler.perform([request])
        return (lines, words, nil)
    } catch {
        return (lines, words, error.localizedDescription)
    }
}

func cropAndPad(_ image: CGImage, rectPx: CGRect, padPx: Int = 24) -> CGImage? {
    let imgRect = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    let clamped = rectPx.intersection(imgRect).integral
    guard clamped.width >= 8, clamped.height >= 8,
          let cropped = image.cropping(to: clamped) else { return nil }

    // Upscale tiny cells + add clean white border + gentle contrast boost for digit OCR
    let scale: CGFloat = max(1.0, min(3.0, 120.0 / CGFloat(cropped.height)))
    let outW = Int(CGFloat(cropped.width) * scale) + padPx * 2
    let outH = Int(CGFloat(cropped.height) * scale) + padPx * 2
    guard let cs = CGColorSpace(name: CGColorSpace.sRGB),
          let ctx = CGContext(
            data: nil,
            width: outW,
            height: outH,
            bitsPerComponent: 8,
            bytesPerRow: 0,
            space: cs,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
          ) else {
        return cropped
    }
    ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: outW, height: outH))
    ctx.interpolationQuality = .high
    ctx.draw(cropped, in: CGRect(x: padPx, y: padPx, width: outW - padPx * 2, height: outH - padPx * 2))
    guard let padded = ctx.makeImage() else { return cropped }

    let ci = CIImage(cgImage: padded)
    if let filter = CIFilter(name: "CIColorControls") {
        filter.setValue(ci, forKey: kCIInputImageKey)
        filter.setValue(1.35, forKey: kCIInputContrastKey)
        filter.setValue(0.0, forKey: kCIInputSaturationKey)
        if let outCI = filter.outputImage {
            let ciCtx = CIContext(options: [.useSoftwareRenderer: true])
            if let enhanced = ciCtx.createCGImage(outCI, from: outCI.extent) {
                return enhanced
            }
        }
    }
    return padded
}

func normalizeTR(_ s: String) -> String {
    return s.lowercased()
        .replacingOccurrences(of: "ı", with: "i")
        .replacingOccurrences(of: "İ", with: "i")
        .replacingOccurrences(of: "ğ", with: "g")
        .replacingOccurrences(of: "ü", with: "u")
        .replacingOccurrences(of: "ş", with: "s")
        .replacingOccurrences(of: "ö", with: "o")
        .replacingOccurrences(of: "ç", with: "c")
        .replacingOccurrences(of: " ", with: "")
}

func cleanDigits(_ s: String) -> String {
    let mapped = s
        .replacingOccurrences(of: "O", with: "0")
        .replacingOccurrences(of: "o", with: "0")
        .replacingOccurrences(of: "D", with: "0")
        .replacingOccurrences(of: "I", with: "1")
        .replacingOccurrences(of: "l", with: "1")
        .replacingOccurrences(of: "|", with: "1")
        .replacingOccurrences(of: "S", with: "5")
        .replacingOccurrences(of: "B", with: "8")
    let digits = mapped.filter { $0.isNumber }
    return digits
}

func parseScoreCellText(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    if trimmed == "-" || trimmed == "—" || trimmed == "/" || trimmed.lowercased() == "x" {
        return "0"
    }
    let digits = cleanDigits(trimmed)
    if digits.isEmpty { return nil }
    // Score in a box is at most 3 digits (e.g. 100)
    if digits.count <= 3 {
        return String(Int(digits) ?? 0)
    }
    return nil
}

func extractHeaderFields(from observations: [TextObs], tableTopY: CGFloat) -> (name: String, section: String, studentNo: String) {
    // Only consider text above the score table (or top 55% if table not anchored)
    let headerObs = observations
        .filter { $0.midY < tableTopY }
        .sorted { abs($0.midY - $1.midY) < 0.03 ? $0.minX < $1.minX : $0.midY < $1.midY }

    var name = ""
    var section = ""
    var studentNo = ""

    // Combine full header line text for regex extraction first
    let fullHeader = headerObs.map { $0.text }.joined(separator: "  ")

    // Helper: strip underlines/dots
    func cleanVal(_ v: String) -> String {
        return v
            .replacingOccurrences(of: "_", with: " ")
            .replacingOccurrences(of: "…", with: " ")
            .replacingOccurrences(of: ":", with: " ")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // 1. Anchor-based spatial extraction
    let nameAnchor = headerObs.first { let n = normalizeTR($0.text); return n.contains("adivesoyad") || n.contains("adisoyad") || n.contains("adsoyad") }
    let secAnchor = headerObs.first { let n = normalizeTR($0.text); return n.contains("sinifi") || n.contains("subesi") || n.contains("sinif/sube") }
    let noAnchor = headerObs.first { let n = normalizeTR($0.text); return n.contains("ogrencinumara") || n.contains("okulno") || n.contains("ogrencino") || n.contains("numarasi") }

    // Same-line text right of Name anchor, left of Section anchor
    if let na = nameAnchor {
        // Check if text after ":" is inside the same observation
        if let colon = na.text.firstIndex(of: ":") {
            let after = cleanVal(String(na.text[na.text.index(after: colon)...]))
            if after.count >= 2 { name = after }
        }
        if name.isEmpty {
            let limitX = secAnchor?.minX ?? (noAnchor?.minX ?? 0.55)
            let rightParts = headerObs.filter {
                $0.minX >= na.maxX - 0.02 && $0.maxX <= limitX + 0.03 && abs($0.midY - na.midY) < 0.09
            }
            name = cleanVal(rightParts.map { $0.text }.joined(separator: " "))
        }
    }

    if let sa = secAnchor {
        if let colon = sa.text.firstIndex(of: ":") {
            let after = cleanVal(String(sa.text[sa.text.index(after: colon)...]))
            if !after.isEmpty { section = after }
        }
        if section.isEmpty {
            let limitX = noAnchor?.minX ?? 0.78
            let rightParts = headerObs.filter {
                $0.minX >= sa.maxX - 0.02 && $0.maxX <= limitX + 0.03 && abs($0.midY - sa.midY) < 0.09
            }
            section = cleanVal(rightParts.map { $0.text }.joined(separator: " "))
        }
    }

    if let noa = noAnchor {
        if let colon = noa.text.firstIndex(of: ":") {
            let after = cleanDigits(String(noa.text[noa.text.index(after: colon)...]))
            if !after.isEmpty { studentNo = after }
        }
        if studentNo.isEmpty {
            let rightParts = headerObs.filter {
                $0.minX >= noa.maxX - 0.02 && abs($0.midY - noa.midY) < 0.09
            }
            studentNo = cleanDigits(rightParts.map { $0.text }.joined(separator: " "))
        }
    }

    // Fallback regex on joined header text
    if section.isEmpty {
        if let r = fullHeader.range(of: "\\b(9|10|11|12|5|6|7|8)\\s*[-/]?\\s*[A-ZÇĞİÖŞÜ]\\b", options: .regularExpression) {
            section = String(fullHeader[r]).replacingOccurrences(of: " ", with: "")
        }
    }
    if studentNo.isEmpty {
        // Look for standalone 2-5 digit number in right half of header
        if let cand = headerObs.last(where: { $0.minX > 0.6 && cleanDigits($0.text).count >= 2 && cleanDigits($0.text).count <= 6 }) {
            studentNo = cleanDigits(cand.text)
        }
    }

    return (name, section, studentNo)
}

func main() {
    let args = CommandLine.arguments
    guard args.count >= 2 else {
        fputs("Usage: vision_ocr <image_path> [question_count]\n", stderr)
        exit(2)
    }
    let imgPath = args[1]
    let questionCount = max(4, min(12, args.count >= 3 ? (Int(args[2]) ?? 6) : 6))

    guard let cgImage = loadCGImage(from: imgPath) else {
        let errJson: [String: Any] = ["error": "Görsel yüklenemedi."]
        if let d = try? JSONSerialization.data(withJSONObject: errJson), let s = String(data: d, encoding: .utf8) {
            print(s)
        }
        exit(1)
    }

    // Pass 1: Full strip OCR (Turkish + English for printed anchors & headers)
    var customLabels = ["TOPLAM", "ÖĞRETMEN", "PUAN", "ÇİZELGESİ", "Öğrenci", "Numarası", "Sınıfı", "Şubesi", "Adı", "Soyadı"]
    for i in 1...questionCount { customLabels.append("S\(i)") }

    let pass1 = recognizeText(in: cgImage, languages: ["tr-TR", "en-US"], languageCorrection: false, customWords: customLabels, includeWordBoxes: true)
    let obs = pass1.lines
    let anchorPool = pass1.words.isEmpty ? pass1.lines : (pass1.words + pass1.lines)

    // Locate S1..Sn and TOPLAM printed column headers
    var colAnchors: [Int: TextObs] = [:] // 0..questionCount-1 => S1..Sn, questionCount => TOPLAM
    for o in anchorPool {
        let norm = normalizeTR(o.text).uppercased()
        if norm == "TOPLAM" {
            if colAnchors[questionCount] == nil || o.width < colAnchors[questionCount]!.width {
                colAnchors[questionCount] = o
            }
            continue
        }
        // Match S1..S12 (also tolerate $1)
        let compact = norm.replacingOccurrences(of: "$", with: "S")
        if compact.hasPrefix("S") {
            let numStr = String(compact.dropFirst())
            if let qNum = Int(numStr), qNum >= 1 && qNum <= questionCount {
                let idx = qNum - 1
                if colAnchors[idx] == nil || o.width < colAnchors[idx]!.width {
                    colAnchors[idx] = o
                }
            }
        }
    }

    // Determine table header row Y and column X boundaries
    let foundAnchors = Array(colAnchors.values)
    let totalCols = questionCount + 1 // S1..Sn + TOPLAM
    var headerRowMidY: CGFloat = 0.56
    var headerRowMaxY: CGFloat = 0.64
    var headerRowHeight: CGFloat = 0.08
    var tableFound = false

    if foundAnchors.count >= 2 {
        tableFound = true
        let sortedYs = foundAnchors.map { $0.midY }.sorted()
        headerRowMidY = sortedYs[sortedYs.count / 2]
        let nearRow = foundAnchors.filter { abs($0.midY - headerRowMidY) < 0.12 }
        if !nearRow.isEmpty {
            headerRowMaxY = nearRow.map { $0.maxY }.max() ?? 0.64
            headerRowHeight = max(0.05, nearRow.map { $0.height }.reduce(0, +) / CGFloat(nearRow.count))
        }
    }

    // Estimate linear spacing of column centers from detected anchors
    var colCenters = [CGFloat](repeating: 0, count: totalCols)
    var leftEdge: CGFloat = 0.025
    var rightEdge: CGFloat = 0.975

    let validIndexed = colAnchors
        .filter { abs($0.value.midY - headerRowMidY) < 0.12 }
        .sorted { $0.key < $1.key }

    if validIndexed.count >= 2, let first = validIndexed.first, let last = validIndexed.last, last.key > first.key {
        let stepX = (last.value.midX - first.value.midX) / CGFloat(last.key - first.key)
        for i in 0..<totalCols {
            if let exact = colAnchors[i], abs(exact.midY - headerRowMidY) < 0.12 {
                colCenters[i] = exact.midX
            } else {
                colCenters[i] = first.value.midX + CGFloat(i - first.key) * stepX
            }
        }
        leftEdge = max(0.0, colCenters[0] - stepX * 0.5)
        rightEdge = min(1.0, colCenters[totalCols - 1] + stepX * 0.5)
    } else {
        let stepX = (rightEdge - leftEdge) / CGFloat(totalCols)
        for i in 0..<totalCols {
            colCenters[i] = leftEdge + (CGFloat(i) + 0.5) * stepX
        }
    }

    // Compute horizontal cell bounds [x0, x1] for each column
    var colBounds: [(CGFloat, CGFloat)] = []
    for i in 0..<totalCols {
        let x0 = (i == 0) ? leftEdge : (colCenters[i - 1] + colCenters[i]) * 0.5
        let x1 = (i == totalCols - 1) ? rightEdge : (colCenters[i] + colCenters[i + 1]) * 0.5
        colBounds.append((max(0, x0), min(1, x1)))
    }

    // Vertical band for score boxes: directly below the S1..TOPLAM header row
    let cellTopNorm = min(0.92, headerRowMaxY + headerRowHeight * 0.15)
    let cellBotNorm = min(0.99, max(cellTopNorm + 0.16, cellTopNorm + headerRowHeight * 3.2))

    let imgW = CGFloat(cgImage.width)
    let imgH = CGFloat(cgImage.height)

    // Pass 2: Per-cell cropped digit recognition + Pass 1 spatial fallback
    var rawScores: [String] = []
    var writtenTotalText = ""
    var toplamYaziliMi = false
    var confSum: Float = 0
    var confCount = 0
    var readAnyScore = false

    for i in 0..<totalCols {
        let (x0, x1) = colBounds[i]
        let cellW = x1 - x0
        // Shrink slightly inward to avoid black vertical grid lines
        let insetX = cellW * 0.06
        let rx = (x0 + insetX) * imgW
        let ry = cellTopNorm * imgH
        let rw = max(10, (cellW - insetX * 2) * imgW)
        let rh = max(10, (cellBotNorm - cellTopNorm) * imgH)

        var cellValue: String? = nil
        var cellConf: Float = 0.0

        // Pass 2 cropped OCR
        if let cellImg = cropAndPad(cgImage, rectPx: CGRect(x: rx, y: ry, width: rw, height: rh)) {
            let cellRes = recognizeText(in: cellImg, languages: ["en-US"], languageCorrection: false)
            for co in cellRes.lines {
                if let parsed = parseScoreCellText(co.text) {
                    cellValue = parsed
                    cellConf = co.confidence
                    break
                }
            }
        }

        // Pass 1 spatial fallback if cropped pass missed
        if cellValue == nil {
            let inCell = obs.filter {
                $0.midX >= x0 && $0.midX <= x1 &&
                $0.midY >= headerRowMaxY && $0.midY <= cellBotNorm + 0.05
            }
            for o in inCell {
                if let parsed = parseScoreCellText(o.text) {
                    cellValue = parsed
                    cellConf = o.confidence
                    break
                }
            }
        }

        if i < questionCount {
            if let v = cellValue {
                rawScores.append(v)
                confSum += cellConf
                confCount += 1
                readAnyScore = true
            } else {
                rawScores.append("0")
            }
        } else {
            if let v = cellValue {
                writtenTotalText = v
                toplamYaziliMi = true
                confSum += cellConf
                confCount += 1
            }
        }
    }

    // Header info extraction (Adı Soyadı, Sınıf/Şube, Öğrenci No)
    let tableTopY = tableFound ? max(0.20, headerRowMidY - headerRowHeight * 2.5) : 0.45
    let header = extractHeaderFields(from: obs, tableTopY: tableTopY)

    let avgConf = confCount > 0 ? (confSum / Float(confCount)) : 0.0
    var guven = "orta"
    if tableFound && readAnyScore && avgConf >= 0.72 {
        guven = "yuksek"
    } else if !tableFound || !readAnyScore || avgConf < 0.45 {
        guven = "dusuk"
    }

    var notesParts: [String] = []
    if let err = pass1.errorMsg {
        notesParts.append("Vision uyarısı: \(err)")
    }
    if !tableFound {
        notesParts.append("S1..S\(questionCount) tablo başlıkları tam seçilemedi; tahmini kolonlardan okundu.")
    }
    if !readAnyScore {
        notesParts.append("Puan kutularında okunabilir rakam bulunamadı (boş kağıt veya düşük netlik).")
    }
    notesParts.append("Mac Apple Vision ile çevrimdışı okundu (\(foundAnchors.count)/\(totalCols) sütun başlığı bulundu).")

    let output: [String: Any] = [
        "studentNo": header.studentNo,
        "fullName": header.name,
        "section": header.section,
        "matchedNoHint": "",
        "rawScores": rawScores,
        "rawWrittenTotal": toplamYaziliMi ? writtenTotalText : NSNull(),
        "hadCorrection": false,
        "aiConfidence": guven,
        "notes": notesParts.joined(separator: " "),
        "engine": "mac_apple_vision",
        "anchorsFound": foundAnchors.count
    ]

    if let data = try? JSONSerialization.data(withJSONObject: output, options: []),
       let jsonStr = String(data: data, encoding: .utf8) {
        print(jsonStr)
    }
}

main()
