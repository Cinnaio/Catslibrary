import Foundation

public enum OfflineChapterText {
    public struct Match {
        public let snippet: String
        public let count: Int
    }

    public static func paragraphs(in content: String) -> [String] {
        var text = content.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        if text.range(of: #"(?i)<[a-z][\s\S]*>"#, options: .regularExpression) != nil {
            text = text.replacingOccurrences(of: #"(?is)<!--.*?-->|<(script|style)\b[^>]*>.*?</\1\s*>"#, with: "", options: .regularExpression)
                .replacingOccurrences(of: #"(?i)<br\s*/?>|</(?:p|blockquote|div)>"#, with: "\n", options: .regularExpression)
                .replacingOccurrences(of: #"<[^>]*>"#, with: "", options: .regularExpression)
            text = decodeEntities(text)
        }
        return text.components(separatedBy: "\n")
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    public static func match(in paragraphs: [String], query: String) -> Match? {
        guard !query.isEmpty else { return nil }
        var count = 0
        var snippet = ""
        for paragraph in paragraphs {
            let text = paragraph as NSString
            var from = 0
            while from < text.length, count < 1000 {
                let found = text.range(of: query, options: [.caseInsensitive, .literal],
                    range: NSRange(location: from, length: text.length - from))
                guard found.location != NSNotFound, found.length > 0 else { break }
                if count == 0 {
                    let start = max(0, found.location - 32)
                    let end = min(text.length, NSMaxRange(found) + 56)
                    let excerpt = text.rangeOfComposedCharacterSequences(for: NSRange(location: start, length: end - start))
                    snippet = (excerpt.location > 0 ? "…" : "") + text.substring(with: excerpt) + (NSMaxRange(excerpt) < text.length ? "…" : "")
                }
                count += 1
                from = NSMaxRange(found)
            }
            if count == 1000 { break }
        }
        return count == 0 ? nil : Match(snippet: snippet, count: count)
    }

    private static func decodeEntities(_ text: String) -> String {
        guard text.contains("&"), let pattern = try? NSRegularExpression(pattern: #"&(#(?:[xX][0-9a-fA-F]+|[0-9]+)|[A-Za-z]+);"#) else { return text }
        let named = ["amp": "&", "lt": "<", "gt": ">", "quot": "\"", "apos": "'", "nbsp": " ",
                     "hellip": "…", "mdash": "—", "ndash": "–", "ldquo": "“", "rdquo": "”", "lsquo": "‘", "rsquo": "’"]
        let source = text as NSString
        let decoded = NSMutableString(string: text)
        for match in pattern.matches(in: text, range: NSRange(location: 0, length: source.length)).reversed() {
            let entity = source.substring(with: match.range(at: 1))
            let replacement: String?
            if entity.hasPrefix("#") {
                let digits = entity.dropFirst()
                let hex = digits.first == "x" || digits.first == "X"
                if let codePoint = UInt32(hex ? digits.dropFirst() : digits, radix: hex ? 16 : 10),
                   let scalar = UnicodeScalar(codePoint) {
                    replacement = String(scalar)
                } else {
                    replacement = nil
                }
            } else {
                replacement = named[entity.lowercased()]
            }
            if let replacement { decoded.replaceCharacters(in: match.range, with: replacement) }
        }
        return decoded as String
    }
}
