import SwiftUI

struct ProfileExcerpts: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 30) {
            ExcerptSection(title: "最近的想法", route: .thoughts, identifier: "profile.thoughts",
                           empty: "还没有写下想法") {
                let response: BookshelfResponse = try await APIClient.shared.getReader(
                    "/api/bookshelf?limit=3&offset=0", auth: true
                )
                return Array(response.thoughts.prefix(3))
            } row: { item in
                excerpt(novelID: item.novelId, chapterID: item.chapterId, book: item.novelTitle ?? "作品",
                        chapter: item.chapterTitle ?? "章节", date: item.createdAt,
                        passage: item.selectedText, note: item.thoughtText, hasImage: item.imageUrl?.isEmpty == false)
            }
            ExcerptSection(title: "最近的书签", route: .bookmarks, identifier: "profile.bookmarks",
                           empty: "还没有保存书签") {
                let bookmarks = try await ReaderLibraryAPI.bookmarks()
                return Array(bookmarks.prefix(3))
            } row: { item in
                excerpt(novelID: item.novelId, chapterID: item.chapterId, book: item.novelTitle,
                        chapter: item.chapterTitle, date: item.timestamp, passage: "", note: item.note)
            }
        }
    }

    private func excerpt(novelID: String, chapterID: String, book: String, chapter: String,
                         date: Int64, passage: String, note: String, hasImage: Bool = false) -> some View {
        NavigationLink(value: ProfileRoute.savedChapter(novelID: novelID, chapterID: chapterID)) {
            VStack(alignment: .leading, spacing: 9) {
                if !passage.isEmpty {
                    ReadingSpacePassage(text: passage)
                }
                if !note.isEmpty {
                    Text(note).font(.body).foregroundStyle(ReadingSpace.ink)
                        .lineSpacing(4).appTextLineLimit(4)
                }
                if hasImage { Label("含配图", systemImage: "photo").font(.caption) }
                AppAdaptiveRow(spacing: 8) {
                    Text("《\(book)》").appTextLineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
                    Text(Date(timeIntervalSince1970: Double(date) / 1000), style: .date)
                            .fixedSize(horizontal: false, vertical: true)
                }
                Text(chapter).appTextLineLimit(2)
            }
            .font(.caption)
            .foregroundStyle(ReadingSpace.profileMuted)
            .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityHint("打开原章节")
    }
}

private struct ExcerptSection<Item: Identifiable, Row: View>: View {
    let title: String
    let route: ProfileRoute
    let identifier: String
    let empty: String
    let load: @MainActor () async throws -> [Item]
    let row: (Item) -> Row
    @State private var items: [Item]?
    @State private var error: String?
    @State private var loading = false
    @State private var attempt = 0

    var body: some View {
        VStack(alignment: .leading, spacing: 16) {
            NavigationLink(value: route) {
                HStack {
                    Text(title).font(serifFont(.title3, .medium)).foregroundStyle(ReadingSpace.ink)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: 8)
                    HStack(spacing: 5) {
                        Text("全部")
                        Image(systemName: "chevron.right").font(.caption2).accessibilityHidden(true)
                    }
                    .font(.subheadline).foregroundStyle(AppTheme.primary)
                }
                .frame(minHeight: AppLayout.minimumTouchTarget).contentShape(Rectangle())
            }
            .accessibilityIdentifier(identifier)
            if let error {
                LoadErrorNotice(message: error, isLoading: loading) { attempt += 1 }
            }
            if let items {
                if items.isEmpty && error == nil {
                    Text(empty).font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                }
                ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                    if index > 0 { Divider().overlay(ReadingSpace.profileLine) }
                    row(item).readingSpaceEntrance(index)
                }
            } else if error == nil {
                AppLoadingState("正在读取\(title)…", placement: .inline)
            }
        }
        .task(id: attempt) {
            let scope = RecentReadingPresentation.scope
            loading = true
            defer { if !Task.isCancelled { loading = false } }
            do {
                let result = try await load()
                guard !Task.isCancelled, scope == RecentReadingPresentation.scope else { return }
                items = result
                error = nil
            } catch {
                guard !Task.isCancelled, scope == RecentReadingPresentation.scope else { return }
                self.error = AppCopy.friendlyError(error)
            }
        }
    }
}
