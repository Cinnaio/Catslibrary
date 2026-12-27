import SwiftUI

struct PrivateShelfGroup: Codable, Identifiable {
    let id: String
    let name: String
    let count: Int
}
struct PrivateShelfGroups: Codable { let groups: [PrivateShelfGroup] }
private struct ShelfEditPayload: Encodable {
    let novelIds: [String]
    var note: String? = nil
    var pinned: Bool? = nil
    var groupIds: [String]? = nil
    var addGroupIds: [String]? = nil
    var removeGroupIds: [String]? = nil
    var expectedVersion: Int? = nil
}

struct PrivateBookshelfView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @FocusState private var noteFocused: Bool
    @FocusState private var groupNameFocused: Bool
    @State private var books: [FavoriteItem] = []
    @State private var groups: [PrivateShelfGroup] = []
    @State private var selected = Set<String>()
    @State private var groupID = ""
    @State private var batchGroup = ""
    @State private var groupName = ""
    @State private var renameID = ""
    @State private var deleting: PrivateShelfGroup?
    @State private var editing: FavoriteItem?
    @State private var conflict = false
    @State private var latestSummary: String?
    @State private var note = ""
    @State private var memberships = Set<String>()
    @State private var showGroups = false
    @State private var busy = false
    @State private var loaded = false
    @State private var error: String?
    @State private var generation = 0
    private var scope: String { "\(APIClient.shared.token ?? "")|\(ContentAccessStore.shared.mode)|\(ServerConfig.serverURL)" }
    private var visible: [FavoriteItem] { books.filter { groupID.isEmpty || ($0.groupIds ?? []).contains(groupID) } }
    private var selectedIDs: [String] { books.map(\.novelId).filter { selected.contains($0) } }
    private var showsBatchActionsInContent: Bool {
        dynamicTypeSize >= .xxxLarge || verticalSizeClass == .compact
    }

    var body: some View {
        let selection = selectedIDs
        NavigationStack {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    organizerHeader
                        .padding(.bottom, 16)
                    if let error, editing == nil, !showGroups {
                        LoadErrorNotice(message: error, isLoading: busy) {
                            Task { await run { try await fetch() } }
                        }
                        .padding(.bottom, 8)
                    }
                    if showsBatchActionsInContent && !selection.isEmpty {
                        batchActions(selection)
                            .padding(.bottom, 16)
                            .transition(reduceMotion ? .identity : .opacity)
                    }
                    shelfRows
                }
                .padding(.horizontal, 22)
                .padding(.top, 16)
                .padding(.bottom, 24)
                .frame(maxWidth: 760)
                .frame(maxWidth: .infinity)
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if !showsBatchActionsInContent && !selection.isEmpty {
                    batchActions(selection)
                        .padding(.horizontal, 22)
                        .padding(.vertical, 8)
                        .frame(maxWidth: 760)
                        .frame(maxWidth: .infinity)
                        .background(ReadingSpace.profilePaper, ignoresSafeAreaEdges: .bottom)
                        .transition(reduceMotion ? .identity : .opacity)
                }
            }
            // 只过渡操作条的有无；选中数量变化和账号重载不驱动布局动画。
            .animation(reduceMotion || !loaded ? nil : AppMotion.state, value: selection.isEmpty)
            .background(ReadingSpace.profilePaper)
            .animation(reduceMotion ? nil : AppMotion.micro, value: groupID)
            .readingSpaceNavigation()
            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() }.disabled(busy) } }
            .disabled(busy)
            .task(id: scope) {
                generation += 1; busy = false; books = []; groups = []; selected.removeAll(); editing = nil; loaded = false
                await run { try await fetch() }
            }
            .onChange(of: groupID) { _, _ in selected.removeAll() }
            .onDisappear { generation += 1 }
            .sheet(isPresented: $showGroups) { groupManager }
            .sheet(item: $editing) { book in editor(book) }
        }
        .presentationBackground(ReadingSpace.profilePaper)
    }

    private var organizerHeader: some View {
        VStack(alignment: .leading, spacing: 8) {
            ReaderPanelHeading("整理书架")
            AppAdaptiveRow(spacing: 12) {
                groupPicker("私人分组", selection: $groupID, emptyTitle: "全部收藏")
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    showGroups = true
                } label: {
                    Label("管理私人分组", systemImage: "folder.badge.gearshape")
                        .foregroundStyle(AppTheme.primary)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
            .font(.subheadline)
        }
    }

    @ViewBuilder private var shelfRows: some View {
        let entries = visible
        if busy && !loaded {
            AppLoadingState("正在打开书架…", skeleton: .books)
        } else if loaded && entries.isEmpty {
            let message = groupID.isEmpty ? "暂无收藏" : "这个分组还没有书"
            ContentUnavailableView {
                Label(message, systemImage: "books.vertical")
            } description: {
                if !groupID.isEmpty { Text("可以在全部收藏中选书加入。") }
            }
        } else if loaded {
            Text("\(entries.count) 本")
                .font(.caption.monospacedDigit())
                .foregroundStyle(ReadingSpace.profileMuted)
                .padding(.bottom, 8)
            ForEach(Array(entries.enumerated()), id: \.element.id) { index, book in
                bookRow(book, index: index, entries: entries)
                    .environment(\.coverEntranceIndex, index)
                    .modifier(ShelfRowEntrance(identity: groupID, index: index))
                if index < entries.count - 1 {
                    ReadingSpace.profileLine.frame(height: 0.5)
                        .padding(.leading, 64)
                        .accessibilityHidden(true)
                }
            }
            Text("分组与收藏理由仅自己可见。每次最多整理 100 本。")
                .font(.footnote)
                .foregroundStyle(ReadingSpace.profileMuted)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 16)
        }
    }

    private func groupPicker(_ title: String, selection: Binding<String>, emptyTitle: String) -> some View {
        let current = groups.first { $0.id == selection.wrappedValue }?.name ?? emptyTitle
        return Menu {
            Picker(title, selection: selection) {
                Text(emptyTitle).tag("")
                ForEach(groups) { Text($0.name).tag($0.id) }
            }
        } label: {
            Label {
                Text(current).appTextLineLimit(2)
            } icon: {
                Image(systemName: "chevron.up.chevron.down")
                    .font(.caption.weight(.semibold))
            }
            .foregroundStyle(AppTheme.primary)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 12)
            .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
            .background(ReadingSpace.profilePaper, in: RoundedRectangle(cornerRadius: 10))
            .overlay {
                RoundedRectangle(cornerRadius: 10)
                    .strokeBorder(ReadingSpace.profileLine, lineWidth: 1)
            }
            .contentShape(Rectangle())
        }
        .accessibilityLabel(title)
        .accessibilityValue(current)
    }

    private func batchActions(_ selection: [String]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            AppAdaptiveRow(spacing: 6) {
                Text("已选 \(selection.count) 本")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(ReadingSpace.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Button {
                    selected.removeAll()
                } label: {
                    Text("取消选择")
                        .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                }
                .buttonStyle(.borderless)
                .tint(AppTheme.primary)
            }
            groupPicker("批量归入", selection: $batchGroup, emptyTitle: "选择分组")
            AppAdaptiveRow(spacing: 12) {
                Button {
                    edit(ShelfEditPayload(novelIds: selection, addGroupIds: [batchGroup]), clearSelection: true)
                } label: {
                    Text("加入分组").frame(minHeight: AppLayout.minimumTouchTarget)
                }
                .disabled(batchGroup.isEmpty)
                Button {
                    edit(ShelfEditPayload(novelIds: selection, removeGroupIds: [batchGroup]), clearSelection: true)
                } label: {
                    Text("移出分组").frame(minHeight: AppLayout.minimumTouchTarget)
                }
                .disabled(batchGroup.isEmpty)
                Button {
                    edit(ShelfEditPayload(novelIds: selection, pinned: true), clearSelection: true)
                } label: {
                    Text("置顶").frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                }
            }
            .buttonStyle(.borderless)
            .tint(AppTheme.primary)
        }
        .font(.subheadline)
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(ReadingSpace.profileFill, in: RoundedRectangle(cornerRadius: 14))
    }

    private func bookRow(_ book: FavoriteItem, index: Int, entries: [FavoriteItem]) -> some View {
        let isSelected = selected.contains(book.id)
        let names = groups.filter { (book.groupIds ?? []).contains($0.id) }.map(\.name)

        return HStack(alignment: .top, spacing: 12) {
            NovelCoverView(novelID: book.novelId, updatedAt: book.novelUpdatedAt, size: CGSize(width: 44, height: 64))
            VStack(alignment: .leading, spacing: 4) {
                Text(book.title)
                    .font(serifFont(.headline, .semibold))
                    .foregroundStyle(ReadingSpace.ink)
                    .fixedSize(horizontal: false, vertical: true)
                if book.pinned == true {
                    Label("已置顶", systemImage: "pin.fill")
                        .font(.caption)
                        .foregroundStyle(isSelected ? AppTheme.primaryDeep : AppTheme.primary)
                }
                if !names.isEmpty {
                    Text(names.joined(separator: " · "))
                        .font(.caption)
                        .foregroundStyle(isSelected ? AppTheme.primaryDeep : AppTheme.primary)
                        .appTextLineLimit(2)
                }
                if let note = book.note, !note.isEmpty {
                    Text(note)
                        .font(.subheadline)
                        .foregroundStyle(isSelected ? AppTheme.textSecondary : ReadingSpace.profileMuted)
                        .appTextLineLimit(3)
                }
                Button {
                    conflict = false
                    latestSummary = nil
                    note = book.note ?? ""
                    memberships = Set(book.groupIds ?? [])
                    error = nil
                    editing = book
                } label: {
                    Text("分组与收藏理由")
                        .font(.footnote.weight(.medium))
                        .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                }
                .tint(AppTheme.primary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            VStack(spacing: 0) {
                Button {
                    if isSelected { selected.remove(book.id) }
                    else if selected.count < 100 { selected.insert(book.id) }
                } label: {
                    Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                        .font(.title3)
                        .foregroundStyle(isSelected ? AppTheme.primary : ReadingSpace.profileMuted)
                        .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                }
                .accessibilityLabel("选择《\(book.title)》")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
                Menu {
                    Button(book.pinned == true ? "取消置顶" : "置顶", systemImage: "pin") { edit(ShelfEditPayload(novelIds: [book.id], pinned: book.pinned != true)) }
                    Button("上移", systemImage: "arrow.up") { move(book, direction: "up") }
                        .disabled(index == 0 || entries[index - 1].pinned != book.pinned)
                    Button("下移", systemImage: "arrow.down") { move(book, direction: "down") }
                        .disabled(index == entries.count - 1 || entries[index + 1].pinned != book.pinned)
                } label: {
                    Image(systemName: "ellipsis")
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                }
                .accessibilityLabel("整理《\(book.title)》")
            }
        }
        .buttonStyle(.borderless)
        .padding(.horizontal, 8)
        .padding(.vertical, 10)
        .background(isSelected ? ReadingSpace.profileFill : Color.clear, in: RoundedRectangle(cornerRadius: 10))
    }

    private func editor(_ book: FavoriteItem) -> some View {
        let noteLength = note.utf16.count
        let baseline = editing ?? book
        let original = ShelfEntryDraft(note: baseline.note ?? "", groups: Set(baseline.groupIds ?? []))
        let input = ShelfEntryDraft(note: note, groups: memberships)
        let changed = input != original

        return NavigationStack {
            ReaderPanelPage(prefersSoftTopEdgeOnIPad: true) {
                ReaderPanelHeading(book.title)
                if let error { ReaderPanelNote(error, color: AppTheme.danger) }

                if let latestSummary { ReaderPanelNote(latestSummary) }
                if conflict {
                    Button("核对最新收藏，保留我的输入") {
                        Task { await run {
                            try await fetch()
                            guard let latest = books.first(where: { $0.id == book.id }) else {
                                error = "这本书已不在收藏中，请先复制保留你的理由。"
                                return
                            }
                            let remote = ShelfEntryDraft(note: latest.note ?? "", groups: Set(latest.groupIds ?? []))
                            let merged = input.reconciled(from: original, with: remote, available: Set(groups.map(\.id)))
                            note = merged.note
                            memberships = merged.groups
                            editing = latest
                            conflict = false
                            let names = groups.filter { latest.groupIds?.contains($0.id) == true }.map(\.name)
                            let reason = latest.note.flatMap { $0.isEmpty ? nil : $0 } ?? "无"
                            latestSummary = "最新分组：" + (names.isEmpty ? "无" : names.joined(separator: "、"))
                                + "。最新理由：" + reason + "。再次保存将使用下方的分组与理由。"
                        } }
                    }
                    .buttonStyle(ReaderPanelButtonStyle())
                }
                ReaderPanelSection("放进分组") {
                    if groups.isEmpty {
                        ReaderPanelNote("先在管理分组中创建一个分组。")
                    } else {
                        VStack(spacing: 2) {
                            ForEach(groups) { group in
                                membershipRow(group)
                            }
                        }
                    }
                }

                ReaderPanelSection("我的收藏理由") {
                    VStack(alignment: .leading, spacing: 8) {
                        noteEditor(noteLength: noteLength)
                        if noteLength > 500 {
                            ReaderPanelNote("收藏理由超过 500 字，请缩短后保存。表情等字符可能占用多个字数。",
                                            color: AppTheme.danger)
                        }
                    }
                    ReaderPanelNote("只有你自己可见，换一台设备也能接着整理。")
                }
            }
            .scrollDismissesKeyboard(.interactively)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { EditorCancelButton(changed: changed, busy: busy) { error = nil; editing = nil } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") {
                        edit(ShelfEditPayload(novelIds: [book.id], note: note, groupIds: Array(memberships),
                                              expectedVersion: baseline.organizationVersion ?? 0), closeEditor: true)
                    }
                    .disabled(busy || conflict || noteLength > 500)
                }
            }
            .disabled(busy)
            .interactiveDismissDisabled(busy || changed)
        }
        .presentationBackground(ReadingSpace.profilePaper)
    }

    private func membershipRow(_ group: PrivateShelfGroup) -> some View {
        let isMember = memberships.contains(group.id)

        return Button {
            if isMember { memberships.remove(group.id) }
            else { memberships.insert(group.id) }
        } label: {
            HStack(spacing: 12) {
                Text(group.name)
                    .foregroundStyle(ReadingSpace.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Image(systemName: isMember ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(isMember ? AppTheme.primary : ReadingSpace.profileMuted)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(minHeight: AppLayout.minimumTouchTarget)
            .background(isMember ? ReadingSpace.profileFill : Color.clear, in: RoundedRectangle(cornerRadius: 10))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isMember ? .isSelected : [])
    }

    private func noteEditor(noteLength: Int) -> some View {
        let shape = RoundedRectangle(cornerRadius: AppTheme.fieldCornerRadius)
        let isOverLimit = noteLength > 500
        let border = noteFocused ? AppTheme.primary : contrast == .increased ? ReadingSpace.profileMuted : ReadingSpace.profileLine

        return VStack(alignment: .trailing, spacing: 4) {
            TextEditor(text: $note)
                .scrollContentBackground(.hidden)
                .font(.body)
                .foregroundStyle(ReadingSpace.ink)
                .frame(minHeight: 144)
                .focused($noteFocused)
                .accessibilityLabel("我的收藏理由")
            Text("\(noteLength) / 500")
                .font(.caption.monospacedDigit())
                .foregroundStyle(isOverLimit ? AppTheme.danger : ReadingSpace.profileMuted)
                .accessibilityLabel("收藏理由已用 \(noteLength) 字，上限 500 字")
        }
        .padding(12)
        .background(ReadingSpace.profileFill, in: shape)
        .overlay {
            shape.strokeBorder(border, lineWidth: noteFocused || contrast == .increased ? 1.5 : 0.75)
                .allowsHitTesting(false)
        }
    }

    private var groupManager: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                let editorID = "shelf-group-name-editor"
                ReaderPanelPage(prefersSoftTopEdgeOnIPad: true) {
                    ReaderPanelHeading("私人分组")
                    if let error { ReaderPanelNote(error, color: AppTheme.danger) }
                    groupNameEditor.id(editorID)
                    groupList { group in
                        renameID = group.id
                        groupName = group.name
                        withAnimation(reduceMotion ? nil : AppMotion.micro) {
                            proxy.scrollTo(editorID, anchor: .top)
                        }
                        groupNameFocused = true
                    }
                }
                .scrollDismissesKeyboard(.interactively)
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) {
                        Button("完成") { showGroups = false }.disabled(busy)
                    }
                }
                .disabled(busy)
                .interactiveDismissDisabled(busy)
                .confirmationDialog(
                    "删除这个分组？",
                    isPresented: Binding(get: { deleting != nil }, set: { if !$0 { deleting = nil } }),
                    presenting: deleting
                ) { group in
                    Button("删除「\(group.name)」", role: .destructive) {
                        Task {
                            await run {
                                try await send("DELETE", "/groups/\(group.id)", [String: String]())
                                if groupID == group.id { groupID = "" }
                                if batchGroup == group.id { batchGroup = "" }
                                if renameID == group.id {
                                    renameID = ""
                                    groupName = ""
                                    groupNameFocused = false
                                }
                                try await fetch()
                            }
                        }
                    }
                } message: { _ in
                    Text("删除后只会解除归类。书籍和收藏理由都会保留。")
                }
            }
        }
        .presentationBackground(ReadingSpace.profilePaper)
    }

    private var groupNameEditor: some View {
        let name = groupName.trimmingCharacters(in: .whitespacesAndNewlines)
        let isOverLimit = groupName.utf16.count > 30
        let shape = RoundedRectangle(cornerRadius: AppTheme.fieldCornerRadius)
        let border = groupNameFocused ? AppTheme.primary : contrast == .increased ? ReadingSpace.profileMuted : ReadingSpace.profileLine

        return ReaderPanelSection(renameID.isEmpty ? "新建分组" : "修改名称") {
            TextField("例如：睡前读、想二刷", text: $groupName)
                .textFieldStyle(.plain)
                .foregroundStyle(ReadingSpace.ink)
                .padding(.horizontal, 14)
                .frame(minHeight: AppLayout.minimumTouchTarget)
                .background(ReadingSpace.profileFill, in: shape)
                .overlay {
                    shape.strokeBorder(border, lineWidth: groupNameFocused || contrast == .increased ? 1.5 : 0.75)
                        .allowsHitTesting(false)
                }
                .focused($groupNameFocused)
                .accessibilityLabel("分组名称")

            if isOverLimit {
                ReaderPanelNote("分组名称最多 30 字。", color: AppTheme.danger)
            }
            AppAdaptiveRow(spacing: 12) {
                Button(renameID.isEmpty ? "创建分组" : "保存名称") {
                    let id = renameID
                    Task {
                        await run {
                            try await send(id.isEmpty ? "POST" : "PATCH", "/groups" + (id.isEmpty ? "" : "/\(id)"), ["name": name])
                            try await fetch()
                            groupName = ""
                            renameID = ""
                        }
                    }
                }
                .buttonStyle(ReaderPanelButtonStyle(prominent: true, usesThemeColor: true))
                .disabled(name.isEmpty || isOverLimit)
                if !renameID.isEmpty {
                    Button("取消改名") {
                        renameID = ""
                        groupName = ""
                        groupNameFocused = false
                    }
                    .buttonStyle(ReaderPanelInlineButtonStyle())
                }
            }
        }
    }

    private func groupList(onRename: @escaping (PrivateShelfGroup) -> Void) -> some View {
        ReaderPanelSection("已有分组") {
            if groups.isEmpty {
                ReaderPanelNote("还没有分组。")
            } else {
                VStack(spacing: 0) {
                    ForEach(groups) { group in
                        HStack(spacing: 12) {
                            Text(group.name)
                                .font(serifFont(.body, .medium))
                                .foregroundStyle(ReadingSpace.ink)
                                .fixedSize(horizontal: false, vertical: true)
                                .frame(maxWidth: .infinity, alignment: .leading)
                            Text("\(group.count) 本")
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(ReadingSpace.profileMuted)
                            Menu {
                                Button("改名") { onRename(group) }
                                Button("删除分组", role: .destructive) { deleting = group }
                            } label: {
                                Image(systemName: "ellipsis")
                                    .foregroundStyle(ReadingSpace.profileMuted)
                                    .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                            }
                            .accessibilityLabel("管理「\(group.name)」")
                        }
                        .padding(.vertical, 4)
                        .frame(minHeight: AppLayout.minimumTouchTarget)
                        if group.id != groups.last?.id {
                            ReadingSpace.profileLine
                                .frame(height: 0.5)
                                .accessibilityHidden(true)
                        }
                    }
                }
            }
            ReaderPanelNote("最多 40 个分组。")
        }
    }

    private func path(_ suffix: String) -> String { "/api/bookshelf/organization\(suffix)?contentMode=\(ContentAccessStore.shared.mode)" }
    private func send(_ method: String, _ suffix: String, _ body: some Encodable) async throws {
        let captured = scope, request = generation
        try await APIClient.shared.requestVoid(method, path(suffix), body: try APIClient.shared.jsonBody(body), auth: true)
        guard captured == scope, request == generation, !Task.isCancelled else { throw CancellationError() }
    }
    private func edit(_ payload: ShelfEditPayload, clearSelection: Bool = false, closeEditor: Bool = false) {
        Task { await run {
            let owner = scope, request = generation
            do {
                try await send("PATCH", "/entries", payload)
            } catch APIError.http(status: 409, message: _) where closeEditor {
                guard owner == scope, request == generation else { return }
                conflict = true
                latestSummary = nil
                error = "收藏已变化，请核对最新内容后再保存。"
                return
            }
            // A confirmed PATCH increments the version even when the subsequent GET fails.
            let ids = Set(payload.novelIds)
            for index in books.indices where ids.contains(books[index].id) {
                var book = books[index]
                if let note = payload.note { book.note = note }
                if let pinned = payload.pinned { book.pinned = pinned }
                var groups = Set(payload.groupIds ?? book.groupIds ?? [])
                groups.formUnion(payload.addGroupIds ?? [])
                groups.subtract(payload.removeGroupIds ?? [])
                book.groupIds = Array(groups)
                book.organizationVersion = (book.organizationVersion ?? 0) + 1
                books[index] = book
            }
            if clearSelection { selected.removeAll() }
            if closeEditor { editing = nil }
            do { try await fetch() }
            catch {
                guard owner == scope, request == generation, !Task.isCancelled else { return }
                self.error = "已保存，书架暂未刷新。重试只会重新读取书架。"
            }
        } }
    }
    private func move(_ book: FavoriteItem, direction: String) {
        Task { await run { try await send("POST", "/move", ["novelId": book.id, "direction": direction, "groupId": groupID]); try await fetch() } }
    }
    private func fetch() async throws {
        let captured = scope, request = generation
        let nextGroups: PrivateShelfGroups = try await APIClient.shared.getReader(path("/groups"), auth: true, refresh: true)
        var all: [FavoriteItem] = [], offset = 0
        while true {
            try Task.checkCancellation()
            guard captured == scope, request == generation else { throw CancellationError() }
            let page: BookshelfResponse = try await APIClient.shared.getReader("/api/bookshelf?limit=50&offset=\(offset)&sort=manual", auth: true, refresh: true)
            all += page.favorites
            offset += page.favorites.count
            if page.favorites.isEmpty || offset >= (page.totals?.favorites ?? offset) { break }
        }
        guard captured == scope, request == generation, !Task.isCancelled else { throw CancellationError() }
        groups = nextGroups.groups; books = all; loaded = true
        if !groupID.isEmpty && !groups.contains(where: { $0.id == groupID }) { groupID = "" }
    }
    private func run(_ operation: () async throws -> Void) async {
        guard !busy else { return }
        let captured = scope
        generation += 1; let request = generation
        busy = true; error = nil
        defer { if request == generation { busy = false } }
        do { try await operation() }
        catch is CancellationError { }
        catch { if captured == scope, request == generation { self.error = error.localizedDescription } }
    }
}

private struct ShelfRowEntrance: ViewModifier {
    let identity: String
    let index: Int
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var visible = false
    func body(content: Content) -> some View {
        content.opacity(visible ? 1 : 0).offset(y: visible || reduceMotion ? 0 : 5)
            .task(id: identity) {
                guard !reduceMotion else { visible = true; return }
                visible = false
                withAnimation(.easeOut(duration: 0.18).delay(min(0.24, Double(index) * 0.018))) { visible = true }
            }
    }
}
