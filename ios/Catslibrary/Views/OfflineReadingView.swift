import SwiftUI

/// 离线阅读管理：按小说展示已保存章节，点按即可在无网络时打开。
struct OfflineReadingView: View {
    @Environment(OfflineReadingStore.self) private var offlineStore
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @ScaledMetric(relativeTo: .caption) private var chapterNumberWidth: CGFloat = 24
    @State private var showClearConfirm = false
    @State private var isRemovingAll = false
    @State private var expandedBookIDs: Set<String> = []
    @State private var hasEstablishedInitialExpansion = false
    @State private var isSelectingBooks = false
    @State private var selectedBookIDs: Set<String> = []
    @State private var expandedBookIDsBeforeSelection: Set<String>?
    @State private var showDeleteSelectedConfirm = false
    @State private var isRemovingSelectedBooks = false
    @State private var removalFailure: String?
    @State private var interactionFeedback = 0
    @State private var checkingBookID: String?

    var body: some View {
        List {
            ReaderPanelHeading("离线阅读")
                .listRowInsets(EdgeInsets(top: 20, leading: 22, bottom: 12, trailing: 22))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)

            if offlineStore.books.isEmpty {
                ContentUnavailableView {
                    Label("还没有离线章节", systemImage: "arrow.down.circle")
                } description: {
                    Text("在小说详情页下载章节，没网时也能继续阅读。")
                }
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
            } else {
                Section {
                    summaryRow
                        .listRowBackground(Color.clear)
                        .listRowSeparator(.hidden)
                    if isSelectingBooks {
                        selectionSummaryRow
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)
                            .transition(selectionModeTransition)
                    }
                }
                .listRowInsets(EdgeInsets(top: 12, leading: 22, bottom: 12, trailing: 22))

                ForEach(Array(offlineStore.books.enumerated()), id: \.element.id) { bookIndex, book in
                    Section {
                        Button {
                            if isSelectingBooks {
                                toggleBookSelection(book.id)
                            } else {
                                toggleBook(book.id)
                            }
                        } label: {
                            bookHeader(book, selectionMode: isSelectingBooks)
                        }
                        .buttonStyle(ScaleButtonStyle(pressedScale: 0.985))
                        .disabled(isRemovingSelectedBooks)
                        .readingSpaceEntrance(bookIndex)
                        .listRowSeparator(.hidden)
                        .accessibilityLabel("\(book.novel.title)，\(displayAuthor(for: book.novel))")
                        .accessibilityValue(
                            isSelectingBooks
                                ? selectedBookIDs.contains(book.id) ? "已选择" : "未选择"
                                : expandedBookIDs.contains(book.id)
                                    ? "已展开，\(book.chapters.count)章"
                                    : "已收起，\(book.chapters.count)章"
                        )
                        .accessibilityHint(
                            isSelectingBooks
                                ? "点按选择或取消选择这本书"
                                : "点按展开或收起章节"
                        )

                        if !isSelectingBooks && expandedBookIDs.contains(book.id) {
                            Button {
                                checkingBookID = book.id
                                Task {
                                    await offlineStore.updateDownloadedChapters(for: book.novel)
                                    checkingBookID = nil
                                    if offlineStore.lastError == nil { AppFeedback.success("已检查本机章节版本") }
                                }
                            } label: {
                                if checkingBookID == book.id {
                                    Label("正在核对已下载章节…", systemImage: "arrow.clockwise")
                                } else {
                                    Label("更新已下载章节", systemImage: "arrow.clockwise")
                                }
                            }
                            .frame(minHeight: 44)
                            .disabled(checkingBookID != nil || offlineStore.isBatchDownloading || offlineStore.isRemovingAll)

                            ForEach(Array(book.chapters.enumerated()), id: \.element.id) { index, chapter in
                                NavigationLink {
                                    ReaderView(
                                        novel: book.novel,
                                        chapterOrder: chapter.order,
                                        preloadedChapters: book.chapters,
                                        offlineOnly: true, initialChapterID: chapter.id
                                    )
                                } label: {
                                    chapterRow(chapter)
                                }
                                .navigationLinkIndicatorVisibility(.hidden)
                                .readingSpaceEntrance(index)
                                .listRowInsets(EdgeInsets(top: 12, leading: 22, bottom: 12, trailing: 22))
                                .alignmentGuide(.listRowSeparatorLeading) { _ in 0 }
                                .listRowSeparatorTint(ReadingSpace.profileLine)
                                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                                    Button {
                                        Task {
                                            let removed = await offlineStore.remove(
                                                novelID: book.novel.id,
                                                chapterID: chapter.id
                                            )
                                            if removed {
                                                AppFeedback.success("已删除离线章节")
                                            } else {
                                                AppFeedback.error("离线章节删除失败，请重试")
                                            }
                                        }
                                    } label: {
                                        Label("删除", systemImage: "trash")
                                    }
                                    .tint(AppTheme.danger)
                                }
                            }
                        }
                    }
                    .listRowInsets(EdgeInsets(top: 10, leading: 22, bottom: 10, trailing: 22))
                    .listRowBackground(Color.clear)
                }
            }
        }
        .modifier(ReadingSpaceRoomListStyle())
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        .background(ReadingSpace.profilePaper)
        .readingSpaceNavigation()
        .sensoryFeedback(.selection, trigger: interactionFeedback)
        .onChange(of: offlineStore.sessionGeneration) { _, _ in
            isRemovingSelectedBooks = false
            showDeleteSelectedConfirm = false
            exitBookSelection()
            expandedBookIDs.removeAll()
            expandedBookIDsBeforeSelection = nil
        }
        .toolbar {
            if !offlineStore.books.isEmpty {
                if isSelectingBooks {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("取消") {
                            exitBookSelection()
                        }.disabled(isRemovingSelectedBooks)
                    }
                    ToolbarItem(placement: .topBarTrailing) {
                        Button(role: .destructive) {
                            showDeleteSelectedConfirm = true
                        } label: {
                            if isRemovingSelectedBooks {
                                ProgressView()
                            } else {
                                Text(removalFailure == nil ? "删除" : "重试删除")
                            }
                        }
                        .disabled(
                            selectedBookIDs.isEmpty
                                || isRemovingSelectedBooks || offlineStore.isRemovingBooks || !offlineStore.downloadingChapterIDs.isEmpty
                                || offlineStore.isBatchDownloading
                        )
                        .accessibilityLabel(removalFailure == nil ? "删除所选书籍" : "重试删除所选书籍")
                    }
                } else {
                    ToolbarItemGroup(placement: .topBarTrailing) {
                        Button {
                            enterBookSelection()
                        } label: {
                            AppNavigationIcon("选择", systemName: "checkmark.circle")
                        }
                        .disabled(offlineStore.isBatchDownloading)
                        .accessibilityLabel("选择书籍批量删除")

                        Button {
                            showClearConfirm = true
                        } label: {
                            if isRemovingAll || offlineStore.isRemovingAll {
                                ProgressView()
                            } else {
                                Image(systemName: "trash").scaleEffect(AppNavigationIcon.symbolScale)
                            }
                        }
                        .disabled(isRemovingAll || offlineStore.isRemovingAll)
                        .accessibilityLabel("清除全部离线章节")
                    }
                }
            }
        }
        .task {
            await offlineStore.refresh()
            synchronizeExpandedBooks()
        }
        .refreshable {
            await offlineStore.refresh()
            synchronizeExpandedBooks()
        }
        .confirmationDialog(
            "清除全部离线章节？",
            isPresented: $showClearConfirm,
            titleVisibility: .visible
        ) {
            Button("清除全部", role: .destructive) {
                Task {
                    isRemovingAll = true
                    let removed = await offlineStore.removeAll()
                    isRemovingAll = false
                    if removed {
                        AppFeedback.success("已清除全部离线章节")
                    } else {
                        AppFeedback.error("离线内容清除失败，请重试")
                    }
                }
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("将停止正在进行的下载，并在写入结束后清除已下载章节，需要时可以重新下载。")
        }
        .confirmationDialog(
            "删除所选书籍？",
            isPresented: $showDeleteSelectedConfirm,
            titleVisibility: .visible
        ) {
            Button("删除 \(selectedBookIDs.count) 本", role: .destructive) {
                removeSelectedBooks()
            }
            Button("取消", role: .cancel) {}
        } message: {
            Text("所选书籍的全部离线章节和本机缓存都会被删除。")
        }
        .alert(
            "下载未完成",
            isPresented: Binding(
                get: { offlineStore.lastError != nil },
                set: { if !$0 { offlineStore.clearError() } }
            )
        ) {
            Button("好", role: .cancel) {
                offlineStore.clearError()
            }
        } message: {
            Text(offlineStore.lastError ?? "")
        }
    }

    private var summaryRow: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("已保存到本机")
                .font(.caption)
                .foregroundStyle(ReadingSpace.profileMuted)
            Text("\(offlineStore.books.count) 本书 · \(offlineStore.totalChapterCount) 章")
                .font(serifFont(.title2, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .fixedSize(horizontal: false, vertical: true)
            Text("无网络时仍可打开这些章节")
                .font(.caption)
                .foregroundStyle(ReadingSpace.profileMuted)
        }
        .padding(18)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ReadingSpace.paper, in: RoundedRectangle(cornerRadius: ReadingSpace.panelRadius))
        .overlay {
            RoundedRectangle(cornerRadius: ReadingSpace.panelRadius)
                .strokeBorder(ReadingSpace.profileLine, lineWidth: 0.8)
                .allowsHitTesting(false)
        }
        .accessibilityElement(children: .combine)
    }

    private var isAllBooksSelected: Bool {
        let bookIDs = Set(offlineStore.books.map(\.id))
        return !bookIDs.isEmpty && bookIDs.isSubset(of: selectedBookIDs)
    }

    private var selectionSummaryRow: some View {
        AppAdaptiveRow(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text("已选 \(selectedBookIDs.count) 本")
                    .font(serifFont(.headline, .medium))
                    .foregroundStyle(ReadingSpace.ink)
                Text(removalFailure ?? "选择要删除的离线书籍")
                    .font(.caption)
                    .foregroundStyle(removalFailure == nil ? ReadingSpace.profileMuted : AppTheme.danger)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Button(isAllBooksSelected ? "取消全选" : "全选") {
                toggleAllBookSelection()
            }
            .font(.subheadline.weight(.semibold))
            .buttonStyle(ScaleButtonStyle(pressedScale: 0.94))
            .frame(minHeight: 44)
            .disabled(isRemovingSelectedBooks || offlineStore.isBatchDownloading)
        }
        .padding(16)
        .background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 20))
    }

    private var selectionModeTransition: AnyTransition {
        if reduceMotion {
            return .identity
        }
        return .move(edge: .top).combined(with: .opacity)
    }

    private func bookHeader(
        _ book: OfflineReadingStore.DownloadedBook,
        selectionMode: Bool = false
    ) -> some View {
        let metadata = bookMetadata(for: book.novel)
        return HStack(alignment: .top, spacing: 12) {
            CachedAsyncImage(
                isCover: true,
                url: APIClient.shared.coverURL(
                    novelId: book.novel.id,
                    updatedAt: book.novel.updatedAt
                ),
                targetSize: CGSize(width: 68, height: 96)
            ) { image in
                image.resizable().scaledToFill()
            } placeholder: {
                ZStack {
                    ReadingSpace.profileFill
                    Image(systemName: "book.closed")
                        .foregroundStyle(AppTheme.primary)
                }
            }
            .frame(width: 68, height: 96)
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .firstTextBaseline, spacing: 8) {
                    Text(book.novel.title)
                        .font(serifFont(.headline, .medium))
                        .foregroundStyle(ReadingSpace.ink)
                        .appTextLineLimit(2)
                    Spacer(minLength: 0)
                    if selectionMode {
                        Image(
                            systemName: selectedBookIDs.contains(book.id)
                                ? "checkmark.circle.fill"
                                : "circle"
                        )
                        .font(.title3)
                        .foregroundStyle(
                            selectedBookIDs.contains(book.id)
                                ? AppTheme.primary
                                : ReadingSpace.profileMuted
                        )
                        .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                        .accessibilityHidden(true)
                    } else {
                        Image(
                            systemName: expandedBookIDs.contains(book.id)
                                ? "chevron.up"
                                : "chevron.down"
                        )
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .contentTransition(reduceMotion ? .opacity : .symbolEffect(.replace))
                        .accessibilityHidden(true)
                    }
                }

                Text(displayAuthor(for: book.novel))
                    .font(.footnote)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .appTextLineLimit(1)

                Text(savedProgressText(for: book))
                    .font(.caption.weight(.medium))
                    .foregroundStyle(AppTheme.primary)
                    .appTextLineLimit(2)

                AppAdaptiveRow(spacing: 8) {
                    if !metadata.isEmpty {
                        Text(metadata).appTextLineLimit(2)
                    }
                    if book.novel.hasUpdate {
                        Text("有更新")
                            .foregroundStyle(AppTheme.primary)
                    }
                }
                .font(.caption)
                .foregroundStyle(ReadingSpace.profileMuted)
            }
        }
        .padding(.vertical, 10)
        .contentShape(Rectangle())
        .textCase(nil)
    }

    private func displayAuthor(for novel: Novel) -> String {
        novel.author.isEmpty ? "佚名" : novel.author
    }

    private func bookMetadata(for novel: Novel) -> String {
        var parts: [String] = []
        if let status = novel.statusLabel { parts.append(status) }
        parts.append(contentsOf: novel.categories.prefix(2))
        return parts.joined(separator: " · ")
    }

    private func savedProgressText(for book: OfflineReadingStore.DownloadedBook) -> String {
        let savedCount = book.chapters.count
        let totalCount = max(book.novel.chapterCount, book.novel.remoteChapterCount, savedCount)
        if totalCount > savedCount {
            return "已保存 \(savedCount)/\(totalCount) 章 · 离线可读"
        }
        return "已保存 \(savedCount) 章 · 离线可读"
    }

    private func toggleBook(_ bookID: String) {
        interactionFeedback &+= 1
        let update: () -> Void = {
            if expandedBookIDs.contains(bookID) {
                expandedBookIDs.remove(bookID)
            } else {
                expandedBookIDs.insert(bookID)
            }
        }

        if reduceMotion {
            update()
        } else {
            withAnimation(AppMotion.state, update)
        }
    }

    private func enterBookSelection() {
        guard !offlineStore.books.isEmpty else { return }
        withAnimation(reduceMotion ? nil : AppMotion.structural) {
            isSelectingBooks = true
            selectedBookIDs.removeAll()
            expandedBookIDsBeforeSelection = expandedBookIDs
            expandedBookIDs.removeAll()
        }
    }

    private func exitBookSelection() {
        removalFailure = nil
        withAnimation(reduceMotion ? nil : AppMotion.structural) {
            isSelectingBooks = false
            selectedBookIDs.removeAll()
            if let savedExpansion = expandedBookIDsBeforeSelection {
                let currentBookIDs = Set(offlineStore.books.map(\.id))
                expandedBookIDs = savedExpansion.intersection(currentBookIDs)
            }
            expandedBookIDsBeforeSelection = nil
        }
    }

    private func toggleBookSelection(_ bookID: String) {
        removalFailure = nil
        interactionFeedback &+= 1
        withAnimation(reduceMotion ? nil : AppMotion.state) {
            if selectedBookIDs.contains(bookID) {
                selectedBookIDs.remove(bookID)
            } else {
                selectedBookIDs.insert(bookID)
            }
        }
    }

    private func toggleAllBookSelection() {
        removalFailure = nil
        let bookIDs = Set(offlineStore.books.map(\.id))
        interactionFeedback &+= 1
        withAnimation(reduceMotion ? nil : AppMotion.state) {
            if bookIDs.isSubset(of: selectedBookIDs) {
                selectedBookIDs.removeAll()
            } else {
                selectedBookIDs = bookIDs
            }
        }
    }

    private func removeSelectedBooks() {
        let bookIDs = selectedBookIDs
        guard !bookIDs.isEmpty,
              !isRemovingSelectedBooks,
              !offlineStore.isBatchDownloading else { return }
        isRemovingSelectedBooks = true
        let session = offlineStore.sessionGeneration
        Task {
            guard session == offlineStore.sessionGeneration else { return }
            await offlineStore.removeBooks(novelIDs: bookIDs)
            guard session == offlineStore.sessionGeneration else { return }
            isRemovingSelectedBooks = false
            synchronizeExpandedBooks()
            let count = bookIDs.count - selectedBookIDs.count
            if selectedBookIDs.isEmpty {
                AppFeedback.success("已删除 \(count) 本离线书籍")
                exitBookSelection()
            } else {
                let message = "已删除 \(count) 本，剩余 \(selectedBookIDs.count) 本未删完，可重试删除。"
                removalFailure = message
                AppFeedback.error(message)
            }
        }
    }

    private func synchronizeExpandedBooks() {
        let bookIDs = Set(offlineStore.books.map(\.id))
        selectedBookIDs.formIntersection(bookIDs)
        expandedBookIDs.formIntersection(bookIDs)
        guard !hasEstablishedInitialExpansion,
              let firstBook = offlineStore.books.first else { return }
        expandedBookIDs.insert(firstBook.id)
        hasEstablishedInitialExpansion = true
    }

    private func chapterRow(_ chapter: ChapterMeta) -> some View {
        HStack(spacing: 10) {
            Text(chapter.directoryNumber)
                .font(.caption.monospacedDigit())
                .foregroundStyle(ReadingSpace.profileMuted)
                .fixedSize(horizontal: true, vertical: false)
                .frame(minWidth: chapterNumberWidth, alignment: .leading)

            VStack(alignment: .leading, spacing: 3) {
                Text(chapter.directoryTitle)
                    .font(serifFont(.body, .medium))
                    .foregroundStyle(ReadingSpace.ink)
                    .appTextLineLimit(2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("\(chapter.wordCount) 字 · 离线可读")
                    .font(.caption)
                    .foregroundStyle(ReadingSpace.profileMuted)
            }

            Image(systemName: "checkmark.circle.fill")
                .font(.caption)
                .foregroundStyle(AppTheme.success)
                .accessibilityHidden(true)
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel("第 \(chapter.order) 章，\(chapter.directoryTitle)，离线可读")
    }
}
