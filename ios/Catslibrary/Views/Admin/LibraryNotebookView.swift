import SwiftUI
import CatslibraryCore

struct LibraryWorkspace: Codable, Identifiable {
    let id, title: String
}

private struct NotebookMaterial: Decodable, Equatable {
    struct Source: Decodable, Equatable { let label: String }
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
    @Environment(\.dynamicTypeSize) private var typeSize
    @State private var managingProject = false
    @State private var showingHelp = false
    @State private var expandSummary = false
    @Environment(\.dismiss) private var dismiss
    @State private var page: NotebookPage?
    @State private var editing = false
    @State private var item: NotebookItem?
    @State private var origin: DiscussionPoint?
    @State private var draft = NotebookMaterial()
    @State private var initialDraft = NotebookMaterial()
    @State private var initialEvidence = ""
    @State private var discard = false

    private func leaveEditor() {
        guard !busy else { return }
        if draft != initialDraft || evidence != initialEvidence || days != -1 || usage != "停用" {
            discard = true
        } else {
            editing = false
            error = ""
        }
    }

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
            notebookPage
                .disabled(busy)
                .toolbar { notebookToolbar }
                .alert("手记使用说明", isPresented: $showingHelp) {
                    Button("知道了", role: .cancel) {}
                } message: {
                    Text("在对话中提到资料标题可优先调取。搁置后暂停提供资料，可编辑状态恢复。只有已确定且有效的参考卡参与查书。修改个人卡会更新所有引用。")
                }
                .task {
                    expandSummary = reviewing
                    await run()
                    if current == nil && name.isEmpty {
                        name = suggestedName
                        managingProject = reviewing || !name.isEmpty
                    }
                }
        }
        .tint(AppTheme.primary)
        .presentationBackground(ReadingSpace.profilePaper)
        .presentationDragIndicator(.visible)
        .interactiveDismissDisabled(busy || editing)
    }

    private var notebookPage: some View {
        Group {
            if editing {
                editorPage
            } else {
                notebookList
            }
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
    }

    private var editorPage: some View {
        AgentPanelForm {
            feedback
            editor
        }
        .navigationTitle("编辑与历史")
        .accessibilityAction(.escape) { leaveEditor() }
        .confirmationDialog("放弃手记修改？", isPresented: $discard, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { editing = false; error = "" }
            Button("继续编辑", role: .cancel) {}
        }
    }

    private var notebookList: some View {
        AgentSelectionList("创作手记") {
            feedback
            if let page { contents(page) }
        }
        .buttonStyle(.borderless)
        .searchable(text: $searchText, prompt: "搜索资料、设定与摘录")
        .animation(reduceSearchMotion ? nil : AppMotion.state, value: [filter, searchText])
    }

    @ToolbarContentBuilder
    private var notebookToolbar: some ToolbarContent {
        ToolbarItem(placement: .cancellationAction) {
            if editing {
                Button("取消编辑", action: leaveEditor).disabled(busy)
            } else {
                Button("完成") { dismiss() }.disabled(busy)
            }
        }
        if !editing, page != nil {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    if current != nil { Button("新增项目资料") { begin() } }
                    Button("新建参考卡") { begin(reference: true) }
                    Button("使用说明") { showingHelp = true }
                } label: { AppNavigationIcon("添加资料", systemName: "plus") }
                .disabled(busy)
            }
        }
    }

    private func present<T>(_ value: Binding<T?>) -> Binding<Bool> {
        Binding(get: { value.wrappedValue != nil }, set: { if !$0 { value.wrappedValue = nil } })
    }

    @ViewBuilder private var feedback: some View {
        if busy { ProgressView("正在同步资料…").padding(.vertical, 8) }
        if !error.isEmpty {
            AgentPanelNotice(error, isError: true)
            Button("刷新") { Task { await run() } }.buttonStyle(AgentPanelButtonStyle())
        }
    }

    @ViewBuilder private func contents(_ page: NotebookPage) -> some View {
        DisclosureGroup(isExpanded: $managingProject) {
            projectControls(page)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text(current?.title ?? "本次对话")
                    .font(serifFont(.title3, .medium)).foregroundStyle(ReadingSpace.ink)
                Text("\(page.entries.count) 份资料 · " + (current == nil ? "建立或加入项目" : "项目内共享"))
                    .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
            }.frame(minHeight: 44, alignment: .leading)
        }
        if let points = page.discussion, !points.isEmpty {
            DisclosureGroup(isExpanded: $expandSummary) {
                ForEach(points) { point in
                    discussionRow(point, page.entries)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            } label: {
                Text("讨论摘要 · \(points.filter { $0.reviewed.isEmpty }.count) 条待核对")
                    .font(.subheadline.weight(.medium)).frame(minHeight: 44)
            }
        }
        if page.entries.isEmpty && error.isEmpty && !busy {
            VStack(spacing: 12) {
                NotebookCat().frame(width: 104, height: 76).accessibilityHidden(true)
                Text("还没有收藏的资料").font(serifFont(.title3, .medium))
                Text("把喜欢的片段、人物设定和灵感留在这里吧。")
                    .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                Button("新建参考卡", systemImage: "plus") { begin(reference: true) }
                    .frame(minHeight: 44)
            }
            .multilineTextAlignment(.center).frame(maxWidth: .infinity).padding(.vertical, 24)
        } else if !page.entries.isEmpty {
            library(page.entries)
        }
    }

    private func projectControls(_ page: NotebookPage) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text("项目内共享资料，聊天记录保持独立").font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            TextField("项目代号，不必是书名", text: $name).textFieldStyle(.roundedBorder)
            Button(current == nil ? "从本对话建立项目" : "修改项目名") {
                Task { await run(["action":current == nil ? "attach" : "rename","title":name]) }
            }
            .buttonStyle(AgentPanelButtonStyle())
            .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            if current == nil && !page.workspaces.isEmpty {
                Menu("加入已有项目") {
                    ForEach(page.workspaces) { w in Button(w.title) { target = w } }
                }.frame(minHeight: 44)
            }
        }
    }

    @ViewBuilder private func library(_ items: [NotebookItem]) -> some View {
        filters
        let entries = items.filter {
            (filter.isEmpty || $0.data.kind == filter || $0.data.state == filter) &&
            (searchText.isEmpty || $0.data.title.localizedCaseInsensitiveContains(searchText) ||
                $0.data.content.localizedCaseInsensitiveContains(searchText))
        }
        if entries.isEmpty {
            Button("没有符合条件的资料，清除筛选") { filter = ""; searchText = "" }.frame(minHeight: 52)
        }
        ForEach(Array(entries.enumerated()), id: \.element.id) { index, entry in
            entryRow(entry).readingSpaceEntrance(index)
        }
    }

    @ViewBuilder private var filters: some View {
        let common = ["", "人物", "世界观", "情节"]
        if typeSize.isAccessibilitySize || !common.contains(filter) {
            filterPicker.themedMenuPicker()
        } else {
            HStack(spacing: 8) {
                Picker("资料分类", selection: $filter) {
                    ForEach(common, id: \.self) { key in
                        Text(key.isEmpty ? "全部" : key).tag(key)
                    }
                }.pickerStyle(.segmented)
                Menu {
                    filterPicker
                } label: {
                    Image(systemName: "line.3.horizontal.decrease")
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }.accessibilityLabel("全部分类与状态")
            }
        }
    }

    private var filterPicker: some View {
        Picker("筛选", selection: $filter) {
            Text("全部资料").tag("")
            ForEach(kinds + ["参考"] + states, id: \.self) { Text($0).tag($0) }
        }
    }

    private func entryRow(_ entry: NotebookItem) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Button { begin(entry) } label: {
                VStack(alignment: .leading, spacing: 6) {
                    Text(entry.data.title).font(.headline).foregroundStyle(ReadingSpace.ink)
                    Text(entry.data.content).font(.subheadline).appTextLineLimit(2)
                    Text("\(entry.data.kind) · \(entry.data.state) · \(entry.data.kind == "参考" ? entry.usage : "项目共享") · 第 \(entry.revision) 版")
                        .font(.caption)
                    if let source = entry.data.source { Text(source.label).font(.caption) }
                    if let review = entry.review { Text("待核对 · " + review).font(.caption) }
                    if !entry.warning.isEmpty { Text(entry.warning + " · 已暂停").foregroundStyle(AppTheme.warning) }
                }.multilineTextAlignment(.leading).foregroundStyle(ReadingSpace.profileMuted)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading).contentShape(Rectangle())
            }.buttonStyle(.plain).accessibilityHint("编辑与历史")
            Menu {
                Button("编辑与历史") { begin(entry) }
                if entry.data.kind == "参考" {
                    Menu("使用范围 · " + entry.usage) {
                        ForEach(choices, id: \.self) { choice in
                            Button(choice) { nextUsage = choice; usageChange = entry }
                        }
                    }
                }
                Button("删除", role: .destructive) { removing = entry }
            } label: {
                Image(systemName: "ellipsis").frame(width: 44, height: 44).contentShape(Rectangle())
            }.accessibilityLabel(entry.data.title + "的更多操作")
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
        initialDraft = draft
        initialEvidence = evidence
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
            if draft.kind == "参考" {
                Text("只有已确定且有效的参考卡参与查书。修改个人卡会更新所有引用。")
                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            }
            if draft.kind == "临时试写" && (current == nil || item?.usage == "停用") {
                Text("个人草稿 · 可在其他对话中查看，不会自动用于回复。")
            } else if draft.kind != "参考" {
                Picker("资料分类", selection: $draft.kind) {
                    ForEach(kinds, id: \.self) { Text($0).tag($0) }
                }.themedMenuPicker()
            }
            Picker("资料状态", selection: $draft.state) {
                ForEach(states, id: \.self) { Text($0).tag($0) }
            }.themedMenuPicker()
            if draft.state == "已搁置" {
                Text("搁置后暂停提供资料，修改状态可恢复。").font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            }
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
                editing = false
                if let action = body["action"] as? String, ["attach", "rename"].contains(action) {
                    managingProject = false
                    name = ""
                }
            }
            let result: NotebookPage = try await AdminAPI.parityRequest("GET", path, token: token)
            page = result
            if let referenceSeed, !didPrepareReference {
                didPrepareReference = true
                begin(reference: !referenceSeed.isDraft)
                if referenceSeed.isDraft { draft.kind = "临时试写" }
                draft.title = referenceSeed.title
                draft.content = referenceSeed.text
                if let source = referenceSeed.evidenceID, sources.contains(where: { $0.id == source }) {
                    evidence = source
                }
                initialDraft = draft
                initialEvidence = evidence
            }
        } catch { self.error = error.localizedDescription }
    }
}

/// 线稿使用归一化画布，随手记空状态缩放。
struct NotebookCat: View {
    var compact = false

    var body: some View {
        Canvas { context, size in
            context.scaleBy(x: size.width / 120, y: size.height / 86)
            var lines = Path()
            func move(_ x: CGFloat, _ y: CGFloat) { lines.move(to: CGPoint(x: x, y: y)) }
            func line(_ x: CGFloat, _ y: CGFloat) { lines.addLine(to: CGPoint(x: x, y: y)) }
            func curve(_ x1: CGFloat, _ y1: CGFloat, _ x2: CGFloat, _ y2: CGFloat, _ x: CGFloat, _ y: CGFloat) {
                lines.addCurve(to: CGPoint(x: x, y: y), control1: CGPoint(x: x1, y: y1),
                               control2: CGPoint(x: x2, y: y2))
            }
            // 书脊、封面与纸页
            move(30, 54); line(13, 55); curve(2, 56, 2, 73, 12, 75)
            line(51, 80); line(114, 73); curve(109, 69, 109, 60, 114, 56)
            line(101, 54)
            move(11, 56); line(51, 61); line(114, 56)
            move(51, 61); curve(45, 65, 45, 75, 51, 80)
            if !compact {
                move(45, 61); curve(40, 65, 40, 74, 45, 79)
                move(109, 61); line(64, 65); move(52, 76); line(108, 70)
                move(108, 67); line(86, 69)
            }
            // 蜷起的身体与尾巴
            move(48, 33); curve(69, 6, 108, 19, 107, 41)
            curve(107, 56, 90, 57, 68, 55)
            curve(56, 54, 61, 46, 72, 48)
            curve(97, 52, 99, 39, 88, 35)
            move(63, 47); curve(64, 37, 74, 32, 83, 34)
            move(49, 49); curve(52, 53, 56, 54, 61, 53)
            if !compact { move(69, 49); line(68, 53); move(74, 50); line(73, 54) }
            // 耳朵、闭眼与胡须
            move(18, 39); line(15, 23); line(28, 31)
            curve(32, 30, 36, 30, 39, 31); line(50, 23); line(48, 39)
            curve(56, 59, 11, 62, 18, 39)
            if !compact { move(19, 29); line(21, 35); move(46, 29); line(44, 35) }
            move(23, 42); curve(25, 45, 28, 45, 30, 42)
            move(36, 42); curve(38, 45, 41, 45, 43, 42)
            move(31, 47); line(33, 49); line(35, 47); line(31, 47)
            move(24, 47); line(10, 44); move(24, 49); line(10, 51)
            move(42, 47); line(55, 44); move(42, 49); line(54, 51)
            context.stroke(lines, with: .color(AppTheme.primary.opacity(0.87)),
                           style: StrokeStyle(lineWidth: compact ? 2.8 : 1.15, lineCap: .round, lineJoin: .round))
            for (x, y, r) in [(35.0, 15.0, 3.0), (55.0, 10.0, 6.0), (106.0, 20.0, 3.5)] {
                var star = Path()
                star.move(to: CGPoint(x: x, y: y - r))
                for (dx, dy) in [(0.2, -0.2), (0.8, 0), (0.2, 0.2), (0, 1), (-0.2, 0.2), (-0.8, 0), (-0.2, -0.2)] {
                    star.addLine(to: CGPoint(x: x + dx * r, y: y + dy * r))
                }
                star.closeSubpath()
                context.fill(star, with: .color(AppTheme.primary))
            }
        }
    }
}
