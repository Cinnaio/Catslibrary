import SwiftUI
import CatslibraryCore

struct LibraryWorkspace: Codable, Identifiable {
    let id, title: String
}

private struct NotebookMaterial: Decodable {
    struct Source: Decodable { let label: String }
    var kind = "人物"
    var state = "待讨论"
    var title = ""
    var content = ""
    var scope = ""
    var avoid = ""
    var expiresAt: Double = 0
    var source: Source?
}

private struct NotebookItem: Decodable, Identifiable {
    let id, usage, warning: String
    let review: String?
    let revision: Int
    let data: NotebookMaterial
}
private struct NotebookVersion: Decodable, Identifiable {
    let revision: Int
    let updatedAt: Double
    let data: NotebookMaterial
    var id: Int { revision }
}
private struct DiscussionPoint: Decodable, Identifiable {
    let cursor, label, title, kind, excerpt, original, reviewed: String
    let target: String?
    var id: String { cursor }
}
private struct NotebookPage: Decodable {
    let discussion: [DiscussionPoint]?
    let workspaceId: String?
    let workspaces: [LibraryWorkspace]
    let entries: [NotebookItem]
}
private struct NotebookResult: Decodable {
    let versions: [NotebookVersion]?
}

struct LibraryNotebookView: View {
    let token: String
    let path: String
    let clips: [String]
    let sources: [LibraryWorkspace]
    let reviewing: Bool
    let referenceSeed: ConversationReferenceSeed?
    var suggestedName = ""
    private var referenceTooLong: Bool {
        draft.kind == "参考" && !ConversationReferencePolicy.fitsNotebook(draft.content)
    }
    @State private var didPrepareReference = false
    @State private var expandSummary = false
    @Environment(\.dismiss) private var dismiss
    @State private var page: NotebookPage?
    @State private var editing = false
    @State private var item: NotebookItem?
    @State private var origin: DiscussionPoint?
    @State private var draft = NotebookMaterial()
    @State private var versions: [NotebookVersion] = []
    @State private var name = ""
    @State private var busy = false
    @State private var error = ""
    @Environment(\.accessibilityReduceMotion) private var reduceSearchMotion
    @State private var searchText = ""
    @State private var filter = ""
    @State private var evidence = ""
    @State private var days = -1
    @State private var usage = "停用"
    @State private var removing: NotebookItem?
    @State private var target: LibraryWorkspace?
    @State private var usageChange: NotebookItem?
    @State private var nextUsage = ""
    private let kinds = ["人物","世界观","故事背景","情节","项目记忆","临时试写"]
    private let states = ["待讨论","已确定","备选","已搁置","已否决"]
    private var current: LibraryWorkspace? { page?.workspaces.first { $0.id == page?.workspaceId } }
    private var choices: [String] { current == nil ? ["停用","对话"] : ["停用","对话","项目"] }

    var body: some View {
        NavigationStack {
            AgentPanelForm {
                if busy { ProgressView("正在同步资料…") }
                if !error.isEmpty {
                    AgentPanelNotice(error, isError: true)
                    Button("刷新") { Task { await run() } }.buttonStyle(AgentPanelButtonStyle())
                }
                if editing { editor }
                else if let page { contents(page) }
            }
            .disabled(busy)
            .navigationTitle(current?.title ?? "创作项目与参考库")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                Button(editing ? "放弃修改" : "完成") {
                    if editing { editing = false; error = "" } else { dismiss() }
                }.disabled(busy)
            }
            .task {
                expandSummary = reviewing
                await run()
                if current == nil && name.isEmpty { name = suggestedName }
            }
            .alert("永久删除资料、全部版本和引用？", isPresented: present($removing), presenting: removing) { entry in
                Button("删除", role: .destructive) {
                    Task { await run(["action":"delete","id":entry.id,"revision":entry.revision]) }
                }
                Button("取消", role: .cancel) {}
            }
            .alert("加入项目后不能切换归属。原对话不会自动共享。", isPresented: present($target), presenting: target) { project in
                Button("加入") { Task { await run(["action":"attach","target":project.id]) } }
                Button("取消", role: .cancel) {}
            }
            .alert("更改参考范围可能影响项目中的其他对话", isPresented: present($usageChange), presenting: usageChange) { entry in
                Button("确定") {
                    Task { await run(["action":"use","id":entry.id,"revision":entry.revision,"previous":entry.usage,"usage":nextUsage]) }
                }
                Button("取消", role: .cancel) {}
            }
        }.interactiveDismissDisabled(busy || editing)
    }

    private func present<T>(_ value: Binding<T?>) -> Binding<Bool> {
        Binding(get: { value.wrappedValue != nil }, set: { if !$0 { value.wrappedValue = nil } })
    }

    @ViewBuilder private func contents(_ page: NotebookPage) -> some View {
        Section("项目内共享资料，聊天记录保持独立") {
            TextField("项目代号，不必是书名", text: $name)
            Button(current == nil ? "从本对话建立项目" : "修改项目名") {
                Task { await run(["action":current == nil ? "attach" : "rename","title":name]) }
            }
            .buttonStyle(AgentPanelButtonStyle())
            .disabled(name.isEmpty)
            if current == nil && !page.workspaces.isEmpty {
                Menu("加入已有项目") {
                    ForEach(page.workspaces) { w in Button(w.title) { target = w } }
                }
            }
            if current != nil { Button("新增项目资料") { begin() } }
            Button("新建参考卡") { begin(reference: true) }
        }
        if let points = page.discussion, !points.isEmpty {
            Section {
                DisclosureGroup("讨论摘要 · \(points.filter { $0.reviewed.isEmpty }.count) 条待核对", isExpanded: $expandSummary) {
                    ForEach(points) { point in discussionRow(point, page.entries) }
                }
            }
        }
        Section("在对话中提到资料标题可优先调取。搁置后暂停提供资料，可编辑状态恢复。只有已确定且有效的参考卡参与查书。修改个人卡会更新所有引用。") {
            Picker("筛选", selection: $filter) {
                Text("全部资料").tag("")
                ForEach(kinds + ["参考"] + states, id: \.self) { Text($0).tag($0) }
            }.themedMenuPicker()
            HStack {
                TextField("搜索标题或正文", text: $searchText)
                if !searchText.isEmpty {
                    Button("清除搜索", systemImage: "xmark.circle.fill") { searchText = "" }.labelStyle(.iconOnly)
                }
            }
            let entries = page.entries.filter {
                (filter.isEmpty || $0.data.kind == filter || $0.data.state == filter) &&
                (searchText.isEmpty || $0.data.title.localizedCaseInsensitiveContains(searchText) ||
                    $0.data.content.localizedCaseInsensitiveContains(searchText))
            }
            if entries.isEmpty {
                AgentPanelNotice(filter.isEmpty && searchText.isEmpty ? "还没有资料。" : "没有符合筛选条件的资料。")
            }
            ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
                entryRow(entry).readingSpaceEntrance(index)
            }
            .id([filter, searchText])
            .animation(reduceSearchMotion ? nil : .easeOut(duration: 0.18), value: [filter, searchText])
        }
    }

    private func entryRow(_ entry: NotebookItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("\(entry.data.kind) · \(entry.data.state) · 第 \(entry.revision) 版").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            Text(entry.data.title).font(.headline)
            Text(entry.data.content).lineLimit(4)
            if let source = entry.data.source { Text(source.label).font(.caption) }
            if let review = entry.review { Text("待核对 · " + review).font(.caption).foregroundStyle(ReadingSpace.profileMuted) }
            if !entry.warning.isEmpty { Text(entry.warning + " · 已暂停").foregroundStyle(AppTheme.warning) }
            if entry.data.kind == "参考" {
                Menu("使用范围 · " + entry.usage) {
                    ForEach(choices, id: \.self) { choice in
                        Button(choice) { nextUsage = choice; usageChange = entry }
                    }
                }
            }
            HStack {
                Button("编辑与历史") { begin(entry) }
                Spacer()
                Button("删除", role: .destructive) { removing = entry }
            }.buttonStyle(.borderless)
        }
    }

    private func discussionRow(_ point: DiscussionPoint, _ entries: [NotebookItem]) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text("\(point.label) · #\(point.cursor)").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            Text(point.excerpt)
            if point.original != point.excerpt {
                DisclosureGroup("展开原话") { Text(point.original).textSelection(.enabled) }
            }
            if point.reviewed.isEmpty {
                if current != nil {
                    if let match = entries.first(where: { $0.id == point.target }) {
                        DisclosureGroup("对照《\(match.data.title)》 · 第 \(match.revision) 版 · \(match.data.state)") {
                            Text(match.data.content)
                        }
                    }
                    Button("整理为新资料") { begin(point: point) }
                    let notes = entries.filter { $0.data.kind != "参考" }
                    if !notes.isEmpty {
                        Menu("修订已有资料") {
                            ForEach(notes) { note in
                                Button("\(note.data.kind) · \(note.data.title) · 第 \(note.revision) 版") { begin(note, point: point) }
                            }
                        }
                    }
                }
                Button("忽略") { Task { await run(["action":"ignore","origin":point.cursor]) } }
            } else {
                Text(point.reviewed == "saved" ? "已保存" : "已忽略").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            }
        }.buttonStyle(.borderless)
    }

    private func begin(_ entry: NotebookItem? = nil, reference: Bool = false, point: DiscussionPoint? = nil) {
        origin = point
        item = entry
        draft = entry?.data ?? NotebookMaterial()
        if let point, entry == nil {
            draft.title = point.title
            draft.content = point.original.utf16.count <= 4000 ? point.original : point.excerpt
            draft.kind = point.kind
        }
        if reference { draft.kind = "参考"; draft.state = "已确定" }
        evidence = ""; days = -1; usage = "停用"; versions = []; error = ""
        editing = true
    }

    @ViewBuilder private var editor: some View {
        if let origin {
            Section("作者原话 · #\(origin.cursor)") {
                Text(origin.original).textSelection(.enabled)
                if let item {
                    DisclosureGroup("第 \(item.revision) 版 · \(item.data.title)") { Text(item.data.content) }
                    Button("追加原话") { draft.content += "\n" + origin.original }
                }
            }
        }
        Section("试写不会发布，已否决的方向会作为禁用设定保留") {
            if draft.kind != "参考" {
                Picker("资料分类", selection: $draft.kind) {
                    ForEach(kinds, id: \.self) { Text($0).tag($0) }
                }.themedMenuPicker()
            }
            Picker("资料状态", selection: $draft.state) {
                ForEach(states, id: \.self) { Text($0).tag($0) }
            }.themedMenuPicker()
            TextField("资料标题", text: $draft.title)
            Menu("从对话或草案追加") {
                ForEach(clips.indices, id: \.self) { i in
                    Button(String(clips[i].prefix(38))) {
                        draft.content += (draft.content.isEmpty ? "" : "\n") + clips[i]
                    }
                }
            }
            TextField("资料正文", text: $draft.content, axis: .vertical).lineLimit(4...14)
            if referenceSeed != nil && draft.kind == "参考" && item == nil {
                Text("可在下方选择启用范围。保留「停用」时，只保存参考卡。")
                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            }
            if referenceTooLong {
                AgentPanelNotice("请选留 1200 字以内的参考内容。", isError: true)
            }
        }
        if draft.kind == "参考" { referenceFields }
        Section {
            Button(item == nil || origin != nil ? "确认保存" : "保存新版本") { Task { await save() } }
                .buttonStyle(AgentPanelButtonStyle(prominent: true))
                .disabled(draft.title.isEmpty || draft.content.isEmpty || referenceTooLong)
            if let item {
                Button("查看历史") { Task { await run(["action":"history","id":item.id]) } }
                ForEach(versions) { version in
                    DisclosureGroup("第 \(version.revision) 版 · " + version.data.state) {
                        Text(Date(timeIntervalSince1970: version.updatedAt / 1000).formatted())
                        Text(version.data.title).bold()
                        Text(version.data.content).textSelection(.enabled)
                        if !version.data.avoid.isEmpty { Text("排除 " + version.data.avoid) }
                        if !version.data.scope.isEmpty { Text("适用 " + version.data.scope) }
                        Button("用这版文字继续编辑") {
                            draft = version.data
                            draft.source = item.data.source
                            draft.expiresAt = item.data.expiresAt
                        }
                    }
                }
                if let last = versions.last, last.revision > 1 {
                    Button("更早版本") { Task { await run(["action":"history","id":item.id,"before":last.revision]) } }
                }
            }
        }
    }

    private var referenceFields: some View {
        Section("可绑定本次查到的原章。手写卡无法自动检查来源。") {
            TextField("明确排除", text: $draft.avoid, axis: .vertical)
            TextField("适用人物、章节或场景", text: $draft.scope)
            Picker("原章依据", selection: $evidence) {
                Text(draft.source?.label ?? "未绑定原章").tag("")
                ForEach(sources) { Text($0.title).tag($0.id) }
            }.themedMenuPicker()
            Picker("参考期限", selection: $days) {
                Text(draft.expiresAt > 0 ? "保留至 " + Date(timeIntervalSince1970: draft.expiresAt / 1000).formatted() : "长期").tag(-1)
                Text("设为长期").tag(0)
                ForEach([1,7,30], id: \.self) { Text("\($0) 天").tag($0) }
            }.themedMenuPicker()
            if item == nil {
                Picker("启用范围", selection: $usage) { ForEach(choices, id: \.self) { Text($0).tag($0) } }.themedMenuPicker()
            }
        }
    }

    private func save() async {
        var data: [String: Any] = ["kind":draft.kind,"state":draft.state,"title":draft.title,
            "content":draft.content,"avoid":draft.avoid,"scope":draft.scope,"evidence":evidence]
        if days >= 0 { data["days"] = days }
        var body: [String: Any] = ["action":"save","data":data,"revision":item?.revision ?? 0,"usage":usage]
        if let item { body["id"] = item.id }
        if let origin { body["origin"] = origin.cursor }
        await run(body)
    }

    private func run(_ payload: [String: Any]? = nil) async {
        guard !busy else { return }
        let cache = ReaderSnapshot()
        busy = true; error = ""
        defer { busy = false }
        do {
            if var body = payload {
                if let id = page?.workspaceId { body["workspaceId"] = id }
                let result: NotebookResult = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                if let list = result.versions {
                    versions = body["before"] == nil ? list : versions + list
                    return
                }
                await cache?.invalidateLibrary(SavedLibraryIndex.key)
                editing = false; name = ""
            }
            let result: NotebookPage = try await AdminAPI.parityRequest("GET", path, token: token)
            page = result
            if let referenceSeed, !didPrepareReference {
                didPrepareReference = true
                begin(reference: true)
                draft.title = referenceSeed.title
                draft.content = referenceSeed.text
                if let source = referenceSeed.evidenceID, sources.contains(where: { $0.id == source }) {
                    evidence = source
                }
            }
        } catch { self.error = error.localizedDescription }
    }
}
