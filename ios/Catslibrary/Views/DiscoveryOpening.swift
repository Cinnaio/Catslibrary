import SwiftUI

struct DiscoveryOpening: View {
    let novel: Novel
    let open: () -> Void
    @State private var expanded = false
    @State private var attempt = 0
    @State private var passage: String?
    @State private var error: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    // 只用首批书籍，继续分页时保持推荐不变。
    static func pick(from novels: [Novel], excluding recentID: String?, day: Date = .now) -> Novel? {
        let candidates = novels.prefix(20).filter { $0.chapterCount > 0 && $0.id != recentID }
        guard !candidates.isEmpty else { return nil }
        let index = Calendar.current.ordinality(of: .day, in: .era, for: day) ?? 0
        return candidates[index % candidates.count]
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                withAnimation(reduceMotion ? nil : AppMotion.state) { expanded.toggle() }
            } label: {
                HStack(spacing: 10) {
                    Image(systemName: "book.pages").foregroundStyle(AppTheme.primary)
                    Text("翻开一页").font(serifFont(.headline, .medium)).foregroundStyle(ReadingSpace.ink)
                    Spacer(minLength: 0)
                    Image(systemName: expanded ? "chevron.up" : "chevron.down")
                        .font(.footnote.weight(.medium)).foregroundStyle(ReadingSpace.profileMuted)
                }
                .frame(minHeight: AppLayout.minimumTouchTarget)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue(expanded ? "已展开" : "已收起")
            .accessibilityIdentifier("discovery.opening")
            if expanded {
                if let passage {
                    ReadingSpacePassage(text: passage).readingSpaceEntrance()
                } else if let error {
                    LoadErrorNotice(message: error, isLoading: false) {
                        self.error = nil
                        attempt += 1
                    }
                } else {
                    AppLoadingState("正在读取开篇…", placement: .inline)
                }
            }
            Button(action: open) {
                AppAdaptiveRow(spacing: 6) {
                    Text("《\(novel.title)》").appTextLineLimit(2)
                    HStack(spacing: 6) {
                        if !novel.author.isEmpty { Text(novel.author).appTextLineLimit(1) }
                        Image(systemName: "chevron.right").font(.caption2).accessibilityHidden(true)
                    }
                }
                .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityHint("打开书籍详情")
        }
        .task(id: expanded ? attempt : nil) {
            guard expanded, passage == nil, error == nil else { return }
            let scope = RecentReadingPresentation.scope
            do {
                let list: ChaptersResponse = try await APIClient.shared.getReader(
                    "/api/chapters?" + HomeView.query(["novelId": novel.id])
                )
                guard !Task.isCancelled, scope == RecentReadingPresentation.scope else { return }
                guard let first = list.chapters.first, first.novelId == novel.id else {
                    error = "这本书暂时没有可读章节。"
                    return
                }
                let result: ChapterResponse = try await APIClient.shared.getReader(
                    "/api/chapters/\(ReaderMediaAPI.pathSegment(first.id))?format=text", refresh: true
                )
                guard !Task.isCancelled, scope == RecentReadingPresentation.scope else { return }
                let chapter = result.chapter
                guard chapter.id == first.id, chapter.novelId == novel.id,
                      let text = Self.opening(from: chapter.content, title: chapter.title) else {
                    error = "暂时没有可展示的开篇。"
                    return
                }
                passage = text
            } catch {
                guard !Task.isCancelled, scope == RecentReadingPresentation.scope else { return }
                self.error = AppCopy.friendlyError(error)
            }
        }
    }

    static func opening(from content: String, title: String) -> String? {
        let lines = content.prefix(2000).split(whereSeparator: \.isNewline)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let start = lines.first == title ? lines.dropFirst() : lines[...]
        let text = start.prefix(3).joined(separator: "\n")
        guard !text.isEmpty else { return nil }
        return text.count > 120 ? String(text.prefix(120)) + "…" : text
    }
}
