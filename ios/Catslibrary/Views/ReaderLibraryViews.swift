import SwiftUI

/// 使用章节 ID 定位，避免目录重排后按旧章序打开其他章节。
struct SavedChapterDestination: View {
    let novelID: String
    let chapterID: String
    var localOnly = false
    var progress: ReadingProgress? = nil
    @State private var launch: ReaderLaunch?
    @State private var error: String?
    @State private var attempt = 0
    private struct Detail: Decodable { let novel: Novel }

    var body: some View {
        Group {
            if let launch {
                ReaderView(novel: launch.novel, chapterOrder: launch.chapterOrder, preloadedChapters: launch.preloadedChapters,
                           offlineOnly: localOnly, initialChapterID: chapterID, entryProgress: progress)
            } else if let error {
                ContentUnavailableView {
                    Label("无法打开章节", systemImage: "book.closed")
                } description: { Text(error) } actions: {
                    Button("重试") { attempt += 1 }
                }
            } else {
                AppLoadingState("正在打开章节…")
                    .frame(maxHeight: .infinity)
                    .background(ReadingSpace.profilePaper)
            }
        }
        .task(id: "\(ContentAccessStore.shared.revision):\(attempt)") {
            launch = nil
            error = nil
            let revision = ContentAccessStore.shared.revision
            let cache = ReaderSnapshot()
            let directory = "/api/chapters?" + HomeView.query(["novelId": novelID])
            let detailKey = "detail-" + novelID
            if let cache, let saved = await cachedLaunch(cache, detailKey: detailKey, directory: directory),
               !Task.isCancelled, cache.isCurrent {
                launch = saved
                return
            }
            guard !Task.isCancelled, revision == ContentAccessStore.shared.revision, cache?.isCurrent != false else { return }
            if localOnly {
                error = "本机没有保存这一章，请联网后再试。"
                return
            }
            do {
                async let detail: Detail = APIClient.shared.getReader("/api/novels/\(novelID)", timeout: ReaderSnapshot.refreshTimeout)
                async let list: ChaptersResponse = APIClient.shared.getReader(directory, timeout: ReaderSnapshot.refreshTimeout)
                let (book, chapters) = try await (detail, list)
                guard !Task.isCancelled, revision == ContentAccessStore.shared.revision else { return }
                guard book.novel.id == novelID, chapters.chapters.allSatisfy({ $0.novelId == novelID }),
                      let chapter = chapters.chapters.first(where: { $0.id == chapterID }) else {
                    error = "该章节已移除或暂不可访问。"
                    await cache?.remove(key: detailKey)
                    return
                }
                launch = ReaderLaunch(novel: book.novel, chapterOrder: chapter.order, preloadedChapters: chapters.chapters)
                await cache?.save(book.novel, key: detailKey)
            } catch {
                guard !Task.isCancelled, revision == ContentAccessStore.shared.revision else { return }
                self.error = AppCopy.friendlyError(error)
                if ReaderSnapshot.deniesBook(error) { await cache?.remove(key: detailKey) }
            }
        }
    }

    private func cachedLaunch(_ cache: ReaderSnapshot, detailKey: String, directory: String) async -> ReaderLaunch? {
        var saved = await cache.read(Novel.self, key: detailKey)
        if saved == nil {
            let recent = await cache.read(RecentSnapshot.self, key: ReaderSnapshot.recentKey)
            saved = recent?.visible.first { $0.novelId == novelID }?.asNovel
        }
        let safe = ContentAccessStore.shared.mode == "safe"
        let download = safe ? OfflineReadingStore.shared.books.first { $0.id == novelID } : nil
        guard let book = saved ?? download?.novel, book.id == novelID, !safe || !book.isRestricted,
              let body: ChapterResponse = await APIClient.shared.cachedReaderChapter("/api/chapters/\(chapterID)"),
              body.chapter.id == chapterID, body.chapter.novelId == novelID else { return nil }
        let list: ChaptersResponse? = await APIClient.shared.cachedReaderChapter(directory)
        let c = body.chapter
        let current = ChapterMeta(id: c.id, novelId: c.novelId, title: c.title, order: c.order, wordCount: c.wordCount,
                                  sourceUrl: c.sourceUrl, createdAt: c.createdAt, contentRevision: c.contentRevision)
        if localOnly {
            guard let account = AppState.shared.localAccountID else { return nil }
            let candidates = [current] + (download?.chapters ?? []) + (list?.chapters ?? [])
            let available = await LocalLibrary.readableChapters(candidates, novelID: novelID, account: account)
            guard available.contains(where: { $0.id == chapterID }) else { return nil }
            return ReaderLaunch(novel: book, chapterOrder: current.order, preloadedChapters: available)
        }
        let chapters = list?.chapters ?? download?.chapters ?? [current]
        guard chapters.allSatisfy({ $0.novelId == novelID }),
              let chapter = chapters.first(where: { $0.id == chapterID }) else { return nil }
        // 已有完整目录时交给阅读器复用并后台刷新；仅有下载记录时传入本机目录。
        return ReaderLaunch(novel: book, chapterOrder: chapter.order, preloadedChapters: list == nil ? chapters : [])
    }
}

struct ReaderBookmarksView: View {
    var localOnly = false
    @State private var items: [ReaderBookmark] = []
    @State private var itemsRevision: [UUID]?
    @State private var loading = false
    @State private var error: String?
    @State private var editing: ReaderBookmark?
    @State private var attempt = UUID()
    @State private var requestID = UUID()

    var body: some View {
        let isCurrent = itemsRevision?.first == ContentAccessStore.shared.revision
        let items = isCurrent ? self.items : []
        List {
            ReaderPanelHeading("我的书签")
                .listRowInsets(EdgeInsets(top: 20, leading: 22, bottom: 20, trailing: 22))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)

            if let error, isCurrent {
                LoadErrorNotice(message: error, isLoading: loading) { attempt = UUID() }
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            if !isCurrent || (loading && items.isEmpty) {
                AppLoadingState("正在读取书签…", skeleton: .rows)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            if isCurrent && !loading && error == nil && items.isEmpty {
                ContentUnavailableView("还没有书签", systemImage: "bookmark", description: Text("阅读时从更多菜单保存当前章节。"))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                NavigationLink {
                    SavedChapterDestination(novelID: item.novelId, chapterID: item.chapterId, localOnly: localOnly)
                } label: {
                    VStack(alignment: .leading, spacing: 10) {
                        Text(item.novelTitle)
                            .font(.caption)
                            .foregroundStyle(ReadingSpace.profileMuted)
                            .appTextLineLimit(1)
                        Text(item.chapterTitle)
                            .font(serifFont(.headline, .medium))
                            .foregroundStyle(ReadingSpace.ink)
                            .appTextLineLimit(2)
                        if !item.note.isEmpty {
                            Text(item.note)
                                .font(.subheadline)
                                .foregroundStyle(ReadingSpace.ink)
                                .lineSpacing(4)
                                .appTextLineLimit(3)
                        }
                    }
                    .padding(.vertical, 10)
                }
                .navigationLinkIndicatorVisibility(.hidden)
                .accessibilityIdentifier("bookmarks.item.\(item.id)")
                .readingSpaceEntrance(index)
                .listRowInsets(EdgeInsets(top: 12, leading: 22, bottom: 12, trailing: 22))
                .listRowBackground(Color.clear)
                .listRowSeparatorTint(ReadingSpace.profileLine)
                .swipeActions {
                    if !localOnly { Button("编辑", systemImage: "pencil") { editing = item } }
                }
                .contextMenu { if !localOnly { Button("编辑书签", systemImage: "pencil") { editing = item } } }
            }
        }
        .modifier(ReadingSpaceRoomListStyle())
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        .background(ReadingSpace.profilePaper)
        .readingSpaceNavigation()
        .task(id: LibraryChanges.bookmarks.scope + [attempt]) { await load() }
        .refreshable { await load() }
        .sheet(item: $editing) { item in
            BookmarkEditorView(novelID: item.novelId, chapterID: item.chapterId, chapterTitle: item.chapterTitle)
        }
    }

    private func load() async {
        let id = UUID()
        requestID = id
        let revision = LibraryChanges.bookmarks.scope
        let changed = itemsRevision != revision
        if itemsRevision?.first != revision.first {
            items = []
            editing = nil
        }
        if changed { error = nil }
        itemsRevision = revision
        loading = true
        defer { if requestID == id { loading = false } }
        let cache = ReaderSnapshot()
        @MainActor func current() -> Bool {
            !Task.isCancelled && requestID == id && revision == LibraryChanges.bookmarks.scope && cache?.isCurrent != false
        }
        if changed || items.isEmpty {
            let saved = await cache?.read([ReaderBookmark].self, key: ReaderSnapshot.bookmarksKey)
            guard current() else { return }
            if let saved { items = saved }
            else if changed { items = [] }
        }
        guard current(), !localOnly else { return }
        do {
            let result = try await ReaderLibraryAPI.bookmarks()
            guard current() else { return }
            items = result
            error = nil
        } catch {
            guard current() else { return }
            if ReaderSnapshot.accessDenied(error) { items = [] }
            self.error = AppCopy.friendlyError(error)
        }
    }
}

struct BookmarkEditorView: View {
    let novelID: String
    let chapterID: String
    let chapterTitle: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.colorSchemeContrast) private var contrast
    @FocusState private var noteFocused: Bool
    @State private var existing: ReaderBookmark?
    @State private var note = ""
    @State private var loaded = false
    @State private var busy = false
    @State private var error: String?
    private var changed: Bool { loaded && note != (existing?.note ?? "") }
    @State private var confirmDelete = false
    @State private var attempt = 0
    @State private var loadedRevision: UUID?

    var body: some View {
        NavigationStack {
            ReaderPanelPage {
                ReaderPanelHeading(loaded ? (existing == nil ? "添加书签" : "编辑书签") : "书签")

                ReaderPanelSection("章节") {
                    Text(chapterTitle)
                        .font(serifFont(.body, .medium))
                        .foregroundStyle(ReadingSpace.ink)
                        .fixedSize(horizontal: false, vertical: true)
                }

                ReaderPanelSection("备注") {
                    VStack(alignment: .leading, spacing: 10) {
                        TextField("为这个章节写一条备注", text: $note, axis: .vertical)
                            .textFieldStyle(.plain)
                            .font(.body)
                            .foregroundStyle(ReadingSpace.ink)
                            .lineSpacing(5)
                            .lineLimit(3...8)
                            .padding(16)
                            .frame(minHeight: 100, alignment: .topLeading)
                            .background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 16))
                            .overlay {
                                RoundedRectangle(cornerRadius: 16)
                                    .strokeBorder(
                                        noteFocused ? AppTheme.primary : contrast == .increased ? ReadingSpace.profileMuted : ReadingSpace.profileLine,
                                        lineWidth: noteFocused || contrast == .increased ? 1.5 : 0.75
                                    )
                                    .allowsHitTesting(false)
                            }
                            .focused($noteFocused)
                            .disabled(!loaded || busy)
                            .accessibilityLabel("书签备注")
                            .accessibilityIdentifier("bookmark.note")
                        Text("\(note.utf16.count)/300")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(note.utf16.count > 300 ? AppTheme.danger : ReadingSpace.profileMuted)
                            .frame(maxWidth: .infinity, alignment: .trailing)
                    }
                    ReaderPanelNote("每章保留一个书签，打开时进入该章节。备注会在 Web 与 iOS 之间同步。")
                    if busy { AppLoadingState("正在更新书签…", placement: .inline) }
                }

                if let error {
                    VStack(alignment: .leading, spacing: 12) {
                        ReaderPanelNote(error, color: AppTheme.danger)
                        if !loaded {
                            Button("重新加载") { attempt += 1 }
                                .buttonStyle(ReaderPanelButtonStyle())
                        }
                    }
                }
                if !loaded && error == nil {
                    if existing == nil { AppLoadingState("正在读取书签…", placement: .inline) }
                    else { ReaderPanelNote("正在核对书签，联网确认后可编辑。") }
                }
                if loaded && existing != nil {
                    Button("删除书签", role: .destructive) { confirmDelete = true }
                        .buttonStyle(ReaderPanelButtonStyle())
                        .disabled(busy)
                        .accessibilityIdentifier("bookmark.delete")
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { EditorCancelButton(changed: changed, busy: busy) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await write(remove: false) } }
                        .disabled(!loaded || busy || note.utf16.count > 300 || loadedRevision != ContentAccessStore.shared.revision)
                }
            }
            .interactiveDismissDisabled(busy || changed)
            .task(id: "\(ContentAccessStore.shared.revision):\(attempt)") { await load() }
            .confirmationDialog("删除这个章节的书签？", isPresented: $confirmDelete, titleVisibility: .visible) {
                Button("删除书签", role: .destructive) { Task { await write(remove: true) } }
                Button("取消", role: .cancel) {}
            }
        }
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDragIndicator(.visible)
    }

    private func load() async {
        loaded = false
        existing = nil
        note = ""
        error = nil
        let revision = ContentAccessStore.shared.revision
        let cache = ReaderSnapshot()
        let saved = await cache?.read([ReaderBookmark].self, key: ReaderSnapshot.bookmarksKey)
        guard !Task.isCancelled, revision == ContentAccessStore.shared.revision, cache?.isCurrent != false else { return }
        existing = saved?.first { $0.novelId == novelID && $0.chapterId == chapterID }
        note = existing?.note ?? ""
        do {
            let items = try await ReaderLibraryAPI.bookmarks()
            guard !Task.isCancelled, revision == ContentAccessStore.shared.revision else { return }
            existing = items.first { $0.novelId == novelID && $0.chapterId == chapterID }
            note = existing?.note ?? ""
            loadedRevision = revision
            loaded = true
        } catch {
            guard !Task.isCancelled, revision == ContentAccessStore.shared.revision else { return }
            if ReaderSnapshot.accessDenied(error) { existing = nil; note = "" }
            self.error = AppCopy.friendlyError(error)
        }
    }

    private func write(remove: Bool) async {
        guard loaded, !busy, loadedRevision == ContentAccessStore.shared.revision else { return }
        let revision = ContentAccessStore.shared.revision
        busy = true
        defer { busy = false }
        do {
            if remove { try await ReaderLibraryAPI.remove(novelID: novelID, chapterID: chapterID) }
            else { _ = try await ReaderLibraryAPI.save(novelID: novelID, chapterID: chapterID, note: note) }
            guard revision == ContentAccessStore.shared.revision else { return }
            dismiss()
        } catch {
            guard revision == ContentAccessStore.shared.revision else { return }
            self.error = AppCopy.friendlyError(error)
        }
    }
}

struct MyThoughtsView: View {
    @State private var history = ThoughtHistory()
    @State private var itemsRevision: [UUID]?
    @State private var loading = false
    @State private var loadingMore = false
    @State private var retryResets = true
    @State private var error: String?
    @State private var requestID = UUID()

    var body: some View {
        let isCurrent = itemsRevision == LibraryChanges.thoughts.scope
        let items = isCurrent ? history.items : []
        List {
            ReaderPanelHeading("我的想法")
                .listRowInsets(EdgeInsets(top: 20, leading: 22, bottom: 20, trailing: 22))
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)

            if let error, isCurrent {
                LoadErrorNotice(message: error, isLoading: loading) { Task { await load(reset: retryResets) } }
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            if isCurrent && !loading && error == nil && items.isEmpty {
                ContentUnavailableView("还没有想法", systemImage: "text.bubble", description: Text("阅读中写下的段评会汇总在这里。"))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                VStack(alignment: .leading, spacing: 12) {
                    NavigationLink {
                        SavedChapterDestination(novelID: item.novelId, chapterID: item.chapterId)
                    } label: {
                        VStack(alignment: .leading, spacing: 12) {
                            if !item.selectedText.isEmpty {
                                ReadingSpaceQuote(text: item.selectedText)
                                    .accessibilityLabel("引用原文，\(item.selectedText)")
                            }
                            Text(item.thoughtText)
                                .font(.body)
                                .foregroundStyle(ReadingSpace.ink)
                                .lineSpacing(5)
                                .appTextLineLimit(6)
                            AppAdaptiveRow(spacing: 8) {
                                Text(item.novelTitle ?? "作品")
                                    .appTextLineLimit(1)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                Text(Date(timeIntervalSince1970: Double(item.createdAt) / 1000), style: .date)
                            }
                            .font(.caption)
                            .foregroundStyle(ReadingSpace.profileMuted)
                            Text(item.chapterTitle ?? "章节")
                                .font(.caption)
                                .foregroundStyle(ReadingSpace.profileMuted)
                                .appTextLineLimit(2)
                        }
                    }
                    .navigationLinkIndicatorVisibility(.hidden)
                    .accessibilityIdentifier("thoughts.item.\(item.id)")
                    if item.imageUrl != nil {
                        ReaderMediaView(path: "/api/thoughts/image/" + ReaderMediaAPI.pathSegment(item.id),
                                        caption: "想法配图", aspectRatio: 4 / 3, maximumHeight: 260)
                    }
                }
                .padding(.vertical, 12)
                .readingSpaceEntrance(index)
                .listRowInsets(EdgeInsets(top: 12, leading: 22, bottom: 12, trailing: 22))
                .listRowBackground(Color.clear)
                .listRowSeparatorTint(ReadingSpace.profileLine)
            }
            if !isCurrent || (loading && (items.isEmpty || loadingMore)) {
                AppLoadingState("正在读取想法…", placement: items.isEmpty ? .page : .inline, skeleton: .rows)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
            else if isCurrent && history.hasMore && error == nil {
                Button("加载更多") { Task { await load(reset: false) } }
                    .disabled(loading)
                    .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget)
                    .foregroundStyle(AppTheme.primary)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
            }
        }
        .modifier(ReadingSpaceRoomListStyle())
        .frame(maxWidth: 760)
        .frame(maxWidth: .infinity)
        .background(ReadingSpace.profilePaper)
        .readingSpaceNavigation()
        .task(id: LibraryChanges.thoughts.scope) { await load(reset: true) }
        .refreshable { await load(reset: true) }
    }

    private func load(reset: Bool) async {
        if !reset && loading { return }
        let id = UUID()
        requestID = id
        let revision = LibraryChanges.thoughts.scope
        let scopeChanged = itemsRevision != revision
        if scopeChanged {
            history = ThoughtHistory()
            error = nil
            itemsRevision = revision
        }
        let replacesItems = reset || scopeChanged
        loading = true
        loadingMore = !replacesItems
        defer { if requestID == id { loading = false; loadingMore = false } }
        let cache = ReaderSnapshot()
        let key = ReaderSnapshot.thoughtsKey
        @MainActor func current() -> Bool {
            !Task.isCancelled && requestID == id && revision == LibraryChanges.thoughts.scope && cache?.isCurrent != false
        }
        if history.items.isEmpty, let saved = await cache?.read(ThoughtHistory.self, key: key) {
            guard current() else { return }
            history = saved
        }
        guard current() else { return }
        // 已浏览的分页一次恢复。刷新中途失败时保留整份列表和原始偏移。
        let targetCount = replacesItems ? max(50, history.offset) : history.offset + 50
        var updated = replacesItems ? ThoughtHistory() : history
        do {
            repeat {
                let result = try await ReaderLibraryAPI.thoughts(limit: 50, offset: updated.offset)
                guard current() else { return }
                updated.append(result, limit: 50)
            } while replacesItems && updated.hasMore && updated.offset < targetCount
            history = updated
            error = nil
            await cache?.save(updated, key: key)
        } catch {
            if ReaderSnapshot.accessDenied(error) { await cache?.invalidateLibrary(key) }
            guard current() else { return }
            if ReaderSnapshot.accessDenied(error) { history = ThoughtHistory() }
            retryResets = replacesItems || ReaderSnapshot.accessDenied(error)
            self.error = AppCopy.friendlyError(error)
        }
    }
}
