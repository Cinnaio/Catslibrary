/// The notebook and personal reference library have separate server contracts.
/// Counts use UTF-16, matching the API. Never shorten the original reply.
enum ConversationReferencePolicy {
    static let notebookLimit = 1_200
    static let personalLimit = 8_000

    static func title(for text: String) -> String {
        guard let line = text.split(whereSeparator: \.isNewline).first(where: {
            $0.contains { !$0.isWhitespace }
        }) else { return "" }
        var title = ""
        for character in line.drop(while: { $0.isWhitespace }).prefix(24) {
            let next = String(character)
            guard title.utf16.count + next.utf16.count <= 100 else { break }
            title += next
        }
        return title
    }

    static func fitsNotebook(_ text: String) -> Bool { text.utf16.count <= notebookLimit }
    static func fitsPersonalLibrary(_ text: String) -> Bool { text.utf16.count <= personalLimit }

    static func canInsert(_ text: String, result: String) -> Bool {
        result.utf16.count <= 8000 && !text.contains("\0") && text.contains { !$0.isWhitespace }
    }

    static func compose(_ input: String, quoting text: String, label: String) -> String {
        guard text.contains(where: { !$0.isWhitespace }) else { return input }
        return appending(text, label: label, to: "") + input
    }

    static func appending(_ text: String, label: String, to input: String) -> String {
        let quote = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline)
            .map { "> " + $0 }.joined(separator: "\n")
        return input + (input.isEmpty ? "" : "\n\n") + "【" + label + "】\n" + quote + "\n\n"
    }
}


enum ConversationScroll {
    static func awayFromEnd(content: Double, viewport: Double, visibleEnd: Double) -> Bool {
        viewport > 0 && content > viewport + 1 && content - max(viewport, visibleEnd) > 90
    }
}

/// Only an author's request can offer a review. Quoted passages and assistant
/// suggestions never authorize a write.
enum ConversationReview: String {
    case book = "核对新书草案"
    case reference = "核对参考档案"
    case workspace = "核对创作项目"
    case launch = "预览建书资料"

    static func requested(in question: String) -> Self? {
        let request = question.split(whereSeparator: \.isNewline)
            .filter { !$0.hasPrefix("> ") }.joined().filter { !$0.isWhitespace }
        if ["暂时不", "不要", "不用", "别帮我", "先不"].contains(where: { request.contains($0) }) { return nil }
        if request.contains("正式建书") || request.contains("正式开始写书") { return .launch }
        if request.contains("参考档案") || request.contains("借鉴偏好") { return .reference }
        if request.contains("新书草案") || request.contains("新书设定") || request.contains("开一本新书") { return .book }
        if request.contains("创作项目") || request.contains("创建项目") || request.contains("项目资料")
            || request.contains("参考库") || request.contains("新建项目") { return .workspace }
        return nil
    }

    static func fields(in answer: String) -> [String: String] {
        var fields = [String: String]()
        for line in answer.split(whereSeparator: \.isNewline) {
            let parts = line.split(maxSplits: 1, whereSeparator: { $0 == "：" || $0 == ":" })
            guard parts.count == 2 else { continue }
            let key = String(parts[0].filter { !$0.isWhitespace && !"*#-•".contains($0) })
            let value = String(parts[1].drop(while: { $0.isWhitespace || $0 == "*" }).reversed()
                .drop(while: { $0.isWhitespace || $0 == "*" }).reversed())
            if !value.isEmpty && !["未定", "待定", "待确认"].contains(value) { fields[key] = value }
        }
        return fields
    }
}
