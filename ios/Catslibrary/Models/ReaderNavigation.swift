import Foundation

/// Index once per directory update, including books with gaps in their chapter numbers.
struct ReaderDirectory {
    let chapters: [ChapterMeta]
    private let byID: [String: Int]
    private let byOrder: [Int: Int]

    init(_ entries: [ChapterMeta] = []) {
        chapters = entries.sorted { $0.order < $1.order }
        var ids: [String: Int] = [:], orders: [Int: Int] = [:]
        for (index, item) in chapters.enumerated() {
            ids[item.id] = index
            orders[item.order] = index
        }
        byID = ids
        byOrder = orders
    }

    func target(id: String, order: Int) -> ChapterMeta? {
        guard let index = id.isEmpty ? byOrder[order] : byID[id] else { return nil }
        return chapters[index]
    }

    func neighbor(order: Int, offset: Int, offline: Bool) -> ChapterMeta? {
        guard let index = byOrder[order], chapters.indices.contains(index + offset) else { return nil }
        let item = chapters[index + offset]
        // Never skip an undownloaded chapter silently.
        return !offline || item.order == order + offset ? item : nil
    }
}

/// Once vertical scrolling, selection or a panel owns a drag, its end cannot turn a chapter.
struct ReaderChapterSwipe {
    private(set) var blocked = false
    static let threshold: CGFloat = 60

    mutating func block() { blocked = true }

    mutating func progress(start: CGFloat, width: CGFloat, x: CGFloat, y: CGFloat, enabled: Bool) -> CGFloat {
        guard !blocked, enabled, start >= 24, start <= width - 24, abs(x) > 0, abs(y) <= abs(x) * 0.6 else {
            blocked = true
            return 0
        }
        return max(-1, min(1, x / Self.threshold))
    }
}

struct ReaderTextSelection {
    enum Owner: Equatable { case paragraph(Int), page(Int) }

    private(set) var owner: Owner?
    private var suppressedUntil: TimeInterval = 0

    mutating func update(_ selected: Bool, owner source: Owner, now: TimeInterval) {
        if selected {
            owner = source
        } else if owner == source {
            owner = nil
            // UIKit may clear the selection before the same tap reaches SwiftUI.
            suppressedUntil = now + 0.2
        }
    }

    func allowsTap(at time: TimeInterval) -> Bool {
        owner == nil && time >= suppressedUntil
    }
}
