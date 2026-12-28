import Foundation

/// The notebook and personal reference library have separate server contracts.
/// Counts use UTF-16, matching the API. Never shorten the original reply.
enum ConversationReferencePolicy {
    static let notebookLimit = 1_200
    static let personalLimit = 8_000

    /// Trigger only on one appended character. A cancelled picker leaves the literal @ in place.
    static func startsReference(previous: String, current: String) -> Bool {
        current.last == "@" && (previous.last?.isWhitespace ?? true) && current.dropLast() == previous
    }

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


enum ConversationStepGroup {
    /// Only count explicit additions from this group, never the whole turn's citations.
    static func title(for steps: ArraySlice<String>) -> String {
        var total = 0
        let suffix = " 处原文"
        for step in steps {
            let parts = step.components(separatedBy: "，新增 ")
            guard parts.count == 2, ["阅读相关章节", "检索书库"].contains(parts[0]),
                  parts[1].hasSuffix(suffix), let count = Int(parts[1].dropLast(suffix.count)), count > 0, count <= Int.max - total
            else { return "已执行 \(steps.count) 次操作" }
            total += count
        }
        return "已查阅 \(total) 处原文"
    }
}

/// Remember the end of the waiting row before a large first batch replaces it.
/// A nil limit means history, an explicit return to latest, or the manuscript reader.
struct ConversationReplyWindow {
    private var waitingHeight: Double?
    var hasStart: Bool { waitingHeight != nil }

    mutating func measureWaitingRow(content: Double) {
        if content > 0 { waitingHeight = content }
    }

    mutating func resumeLatest() { waitingHeight = nil }

    func limit(content: Double, viewport: Double) -> Double? {
        guard let waitingHeight, viewport > 0 else { return nil }
        // Keep the question and status in the upper part of the first screen.
        let top = max(0, waitingHeight - min(160, viewport / 3))
        guard content - viewport > top + ConversationScroll.markerHeight else { return nil }
        return top
    }
}

struct ConversationScroll {
    static let markerHeight = 9.0
    enum End: Equatable { case unknown, reached, near, away }
    enum Jump: Equatable { case idle, waiting, verifying, retrying }

    private var measuredEnd = End.unknown
    var end: End { measuredEnd }
    var awayFromEnd: Bool { measuredEnd == .away }
    var needsJump: Bool { awayFromEnd || measuredEnd == .near }
    private(set) var jump = Jump.idle

    // SwiftUI's container height already excludes both insets. Its offset starts at
    // -topInset, so normalize the origin once, without subtracting the composer again.
    static func end(content: Double, container: Double, offset: Double, topInset: Double) -> End {
        end(content: content, viewport: container, visibleEnd: offset + topInset + container)
    }

    static func end(content: Double, viewport: Double, visibleEnd: Double) -> End {
        guard viewport > 0, content > 0 else { return .unknown }
        let remaining = content - max(viewport, visibleEnd)
        // Only tolerate rounding within the transparent tail, never within message text.
        if remaining <= markerHeight { return .reached }
        return remaining > 90 ? .away : .near
    }

    // Visibility follows the current measurement. An existing jump still targets the
    // actual bottom even after crossing the button's 90-point display threshold.
    mutating func observe(_ end: End) {
        measuredEnd = end
        if end == .reached { jump = .idle }
    }

    var showsLatest: Bool { awayFromEnd && jump == .idle }

    // A transient layout gap during streaming is not a request to read history.
    func showsLatest(following: Bool) -> Bool { !following && showsLatest }

    func shouldFollow(wasFollowing: Bool, movedTowardHistory: Bool) -> Bool {
        if measuredEnd == .reached { return true }
        if movedTowardHistory && needsJump { return false }
        return wasFollowing
    }

    mutating func waitForIdle() {
        if jump == .verifying { jump = .waiting }
    }

    mutating func resumeJump(force: Bool = false) {
        guard jump == .waiting else { return }
        jump = force ? .retrying : .verifying
    }

    // Keep the request alive through deceleration until the scroll view is idle.
    mutating func beginJump() -> Bool {
        guard needsJump, jump == .idle else { return false }
        jump = .verifying
        return true
    }

    mutating func retryIfNeeded() -> Bool {
        guard jump == .verifying, needsJump else { return false }
        jump = .retrying
        return true
    }

    mutating func cancelJump() { jump = .idle }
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
