import SwiftUI

/// Uses the full chapter directory so an earlier graph never traps the picker in its own range.
struct StoryGraphChapterRangeSheet: View {
    let novelID: String
    let selectedChapterID: String?
    let onSelect: (String?) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var chapters: [ChapterMeta] = []
    @State private var search = ""
    @State private var loading = true
    @State private var error: String?
    @State private var reload = 0

    private var filtered: [(ordinal: Int, chapter: ChapterMeta)] {
        let query = search.trimmingCharacters(in: .whitespacesAndNewlines)
        return chapters.enumerated().compactMap { index, chapter in
            let ordinal = index + 1
            guard query.isEmpty || "第 \(ordinal) 章 · \(chapter.title)".localizedCaseInsensitiveContains(query) else { return nil }
            return (ordinal, chapter)
        }
    }

    var body: some View {
        NavigationStack {
            AdminWorkspaceList(maximumWidth: 760) {
                AdminWorkspaceHeading("查看到哪一章", detail: "选择已读章节，只使用截至该章的分析报告。")
                if loading {
                    AppLoadingState("读取章节目录…", skeleton: .chapters).accessibilityIdentifier("storyGraph.rangeLoading")
                } else if let error {
                    LoadErrorNotice(message: error, isLoading: false) { reload += 1 }
                } else if chapters.isEmpty {
                    AccountSettingsNote("本书暂无可选章节。")
                } else {
                    rangeRow("最新章节", chapterID: nil)
                    if filtered.isEmpty {
                        AccountSettingsNote("没有找到这个章节，试试章节序号或标题。")
                        Button("清除搜索") { search = "" }.frame(minHeight: 48)
                    } else {
                        ForEach(Array(filtered.enumerated()), id: \.element.chapter.id) { index, item in
                            rangeRow("第 \(item.ordinal) 章 · \(item.chapter.title)", chapterID: item.chapter.id)
                                .readingSpaceEntrance(index)
                        }
                    }
                }
            }
            .animation(reduceMotion ? nil : AppMotion.state, value: search)
            .searchable(text: $search, prompt: "搜索章节序号或标题")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            }
            .task(id: reload) { await loadChapters() }
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func rangeRow(_ title: String, chapterID: String?) -> some View {
        Button { onSelect(chapterID) } label: {
            HStack(spacing: 14) {
                Text(title)
                    .foregroundStyle(ReadingSpace.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: "checkmark")
                    .foregroundStyle(AppTheme.primary)
                    .opacity(chapterID == selectedChapterID ? 1 : 0)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: 48)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(chapterID == selectedChapterID ? .isSelected : [])
    }

    @MainActor private func loadChapters() async {
        guard let token = APIClient.shared.token else {
            loading = false
            error = "请登录后重新打开章节目录。"
            return
        }
        let server = ServerConfig.shared.baseURL
        loading = true
        error = nil
        func isCurrent() -> Bool {
            !Task.isCancelled && APIClient.shared.token == token && ServerConfig.shared.baseURL == server
        }
        do {
            let result = try await AdminAPI.chapters(novelId: novelID)
            guard isCurrent() else { return }
            chapters = result
            loading = false
        } catch {
            guard isCurrent() else { return }
            self.error = AppCopy.friendlyError(error)
            loading = false
        }
    }
}
