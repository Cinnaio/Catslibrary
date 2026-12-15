import SwiftUI
import CatslibraryCore

private struct LibraryProject: Decodable, Equatable {
    var title = ""
    var author = ""
    var characters = ""
    var world = ""
    var plot = ""
    var preferences = ""
    var revision = 0
    var sessionId: String?
    var fields: [String: String] {
        ["title": title, "author": author, "characters": characters,
         "world": world, "plot": plot, "preferences": preferences]
    }
}
private struct ProjectResult: Decodable {
    let project: LibraryProject
    let session: AIAgentSession?
}

private struct LibraryPlan: Decodable {
    var keep = ""
    var avoid = ""
    var scope = ""
    var days = 0
    var expiresAt: Double = 0
}
private struct LibrarySession: Decodable, Identifiable {
    let id, title: String
    let workspaceId: String?
    let plan: LibraryPlan?
    let project: LibraryProject?
}
private struct LibraryBook: Decodable, Identifiable {
    let id, title, author: String
}
private struct LibrarySelection: Identifiable {
    let id, title: String
    var ordinal = ""
}
private struct LibraryTurn: Decodable, Identifiable {
    struct Source: Decodable, Identifiable {
        let id, book, title, excerpt, novelId: String
        let chapterId: String?
        let number: Int
    }
    struct Input: Decodable {
        struct Reference: Decodable { let novelId: String; let ordinal: Int }
        let selection: [Reference]
        let useLibrary: Bool
    }
    let cursor, taskId, question, status, tokens: String
    let materials: [String]?
    let hint: String?
    let answer, error, step: String?
    let sources: [Source]
    let selection: Input
    var id: String { taskId }
    var active: Bool { status == "queued" || status == "running" }
}

struct LibraryChatView: View {
    private struct Sessions: Decodable { let sessions: [LibrarySession]; let workspaces: [LibraryWorkspace]? }
    private struct Books: Decodable { let books: [LibraryBook] }
    private struct Page: Decodable { let session: LibrarySession; let turns: [LibraryTurn]; let more: Bool }
    private let root = "/api/ai/agent/library"
    let token: String
    let enter: (AIAgentSession) -> Void
    @State private var project = LibraryProject()
    @State private var working = LibraryProject()
    @State private var editingProject = false
    @State private var confirmBook = false
    @State private var excerpt = ""
    @State private var category = 0
    @Environment(\.dismiss) private var dismiss
    @State private var sessions: [LibrarySession] = []
    @State private var workspaces: [LibraryWorkspace] = []
    @State private var showingLaunch = false
    @State private var showingNotebook = false
    @State private var reviewing = false
    @State private var current: LibrarySession?
    @State private var turns: [LibraryTurn] = []
    @State private var more = false
    @State private var input = ""
    @State private var query = ""
    @State private var books: [LibraryBook] = []
    @State private var selection: [LibrarySelection] = []
    @State private var allowSearch = true
    @State private var plan: LibraryPlan?
    @State private var draft = LibraryPlan()
    @State private var editingPlan = false
    @State private var planReady = false
    @State private var picking = false
    @State private var busy = false
    @State private var error = ""
    @State private var title = ""
    @State private var rename = false
    @State private var remove = false
    @State private var requestID = UUID()
    @State private var pending: Data?
    private var active: Bool { turns.last?.active == true }
    private var path: String { root + "/sessions/" + (current?.id ?? "") }

    var body: some View {
        NavigationStack {
            VStack(spacing: 8) {
                transcript
                if !error.isEmpty {
                    Button(error + " · 刷新") { Task { await refresh() } }
                        .foregroundStyle(.red).font(.footnote)
                }
                composer
            }
            .navigationTitle(current?.title.isEmpty == false ? current?.title ?? "" : "书库对话")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("完成") { dismiss() } }
                ToolbarItem(placement: .primaryAction) { history.disabled(busy) }
            }
            .task { await refresh() }
            .task(id: turns.last?.taskId) {
                while active && !Task.isCancelled && error.isEmpty {
                    do { try await Task.sleep(for: .seconds(2)) } catch { return }
                    if !busy { await read() }
                }
            }
            .sheet(isPresented: $showingNotebook, onDismiss: { Task { await refresh() } }) {
                LibraryNotebookView(token: token, path: path + "/notebook", clips: notebookClips, sources: notebookSources, reviewing: reviewing)
            }
            .sheet(isPresented: $showingLaunch) {
                if let workspace = current?.workspaceId {
                    LibraryLaunchView(token: token, path: path + "/launch", workspace: workspace) { session in
                        showingLaunch = false
                        enter(session)
                    }
                }
            }
            .sheet(isPresented: $editingProject) { projectEditor }
            .sheet(isPresented: $editingPlan) { planEditor }
            .sheet(isPresented: $picking) { picker }
            .alert("修改对话标题", isPresented: $rename) {
                TextField("标题", text: $title)
                Button("保存") { Task { await mutate(delete: false) } }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("删除对话、全部消息和本对话的新书草案？独立项目、参考卡和已建作品会保留。", isPresented: $remove, titleVisibility: .visible) {
                Button("删除", role: .destructive) { Task { await mutate(delete: true) } }
            }
        }
    }

    private var notebookClips: [String] {
        let chat = turns.flatMap { [$0.question, $0.answer ?? ""] }
        return (chat + [project.characters, project.world, project.plot, project.preferences, plan?.keep ?? "", plan?.avoid ?? ""]).filter { !$0.isEmpty }
    }

    private var notebookSources: [LibraryWorkspace] {
        var seen = Set<String>()
        return turns.flatMap { $0.sources }.compactMap { source in
            guard source.chapterId != nil, seen.insert(source.id).inserted else { return nil }
            return LibraryWorkspace(id: source.id, title: "《" + source.book + "》" + source.title)
        }
    }

    private func startDiscussion(_ workspace: LibraryWorkspace) async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        do {
            let conversation: LibrarySession = try await AdminAPI.parityRequest("POST", root + "/sessions",
                body: ["workspaceId": workspace.id], token: token)
            sessions.insert(conversation, at: 0)
            switchTo(conversation)
        } catch { self.error = error.localizedDescription }
    }

    private func sessionLabel(_ item: LibrarySession) -> String {
        let prefix = workspaces.first(where: { $0.id == item.workspaceId }).map { "〔" + $0.title + "〕" } ?? ""
        return prefix + (item.title.isEmpty ? "未命名对话" : item.title)
    }

    private var history: some View {
        Menu {
            Button("新对话") { switchTo(nil) }
            if !workspaces.isEmpty {
                Menu("在项目中新开对话") {
                    ForEach(workspaces) { w in Button(w.title) { Task { await startDiscussion(w) } } }
                }
            }
            if current != nil {
                Button("创作项目与参考库") { reviewing = false; showingNotebook = true }.disabled(active || !planReady)
                if current?.workspaceId != nil {
                    Button("从项目正式建书") { showingLaunch = true }.disabled(active || !planReady)
                }
                Button(project.sessionId == nil ? "新书草案" : "继续创作《\(project.title)》") {
                    working = project
                    excerpt = ""
                    category = 0
                    if project.sessionId == nil { editingProject = true }
                    else { Task { await changeProject(confirm: true) } }
                }.disabled(active || !planReady)
                Button("参考档案") {
                    draft = plan ?? LibraryPlan()
                    editingPlan = true
                }.disabled(active || !planReady)
                Button("重命名") { title = current?.title ?? ""; rename = true }
                Button("删除", role: .destructive) { remove = true }
            }
            Section("历史对话") {
                ForEach(sessions) { item in
                    Button(sessionLabel(item)) { switchTo(item) }
                }
            }
        } label: { Label("管理对话", systemImage: "clock.arrow.circlepath") }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 18) {
                    if more { Button("查看更早消息") { Task { await read(older: true) } }.disabled(active || busy) }
                    if turns.isEmpty {
                        ContentUnavailableView("想写一个怎样的故事？", systemImage: "books.vertical",
                            description: Text("直接聊灵感，或用 @ 选书，比较人物和情节。"))
                    }
                    ForEach(turns) { turn in
                        exchange(turn)
                    }
                    Color.clear.frame(height: 1).id("end")
                }.padding(.horizontal)
            }
            .scrollDismissesKeyboard(.interactively)
            .onChange(of: turns.last?.taskId) { _, _ in proxy.scrollTo("end") }
            .onChange(of: turns.last?.status) { _, _ in proxy.scrollTo("end") }
        }
    }

    private func exchange(_ turn: LibraryTurn) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(turn.question).padding(12).background(.quaternary, in: RoundedRectangle(cornerRadius: 16))
                .frame(maxWidth: .infinity, alignment: .trailing)
            if let answer = turn.answer {
                Text(answer).textSelection(.enabled)
            } else if turn.active {
                ProgressView(turn.step ?? "正在准备回复")
            } else {
                Text(turn.status == "cancelled" ? "已停止" : turn.error ?? "回复未完成")
                Button("恢复到输入框") {
                    input = turn.question
                    allowSearch = turn.selection.useLibrary
                    selection = turn.selection.selection.map { ref in
                        LibrarySelection(id: ref.novelId, title: turn.sources.first { $0.novelId == ref.novelId }?.book ?? "原引用",
                            ordinal: ref.ordinal > 0 ? String(ref.ordinal) : "")
                    }
                }.disabled(busy)
            }
            ForEach(turn.sources) { source in
                DisclosureGroup("[\(source.number)] 《\(source.book)》 · \(source.title)") {
                    Text(source.excerpt).textSelection(.enabled)
                    if let chapter = source.chapterId {
                        NavigationLink("阅读原章") {
                            SavedChapterDestination(novelID: source.novelId, chapterID: chapter)
                        }
                    }
                }.font(.subheadline)
            }
            if let hint = turn.hint, turn.cursor == turns.last?.cursor {
                Button("核对" + hint) { reviewing = true; showingNotebook = true }.disabled(active || !planReady)
            }
            if let list = turn.materials, !list.isEmpty {
                DisclosureGroup("本轮资料 · \(list.count)") {
                    ForEach(list.indices, id: \.self) { index in Text(list[index]).font(.caption) }
                }
            }
            if turn.tokens != "0" { Text("本轮 \(turn.tokens) tokens").font(.caption).foregroundStyle(.secondary) }
        }
    }

    private var projectEditor: some View {
        NavigationStack {
            Form {
                Section("摘录后可以先改写，再加入草案") {
                    Menu("从对话摘录") {
                        if let plan, plan.expiresAt == 0 || plan.expiresAt > Date().timeIntervalSince1970 * 1000 {
                            Button("参考档案（转为长期约定）") {
                                category = 3
                                excerpt = ["范围：" + plan.scope, "借鉴：" + plan.keep, "排除：" + plan.avoid].joined(separator: "\n")
                            }
                        }
                        ForEach(turns) { turn in
                            Button("我 · " + String(turn.question.prefix(32))) { excerpt = turn.question }
                            if let answer = turn.answer {
                                Button("助手 · " + String(answer.prefix(32))) { excerpt = answer }
                            }
                        }
                    }
                    if !excerpt.isEmpty {
                        TextField("编辑摘录", text: $excerpt, axis: .vertical)
                        Picker("加入栏目", selection: $category) {
                            Text("人物").tag(0)
                            Text("世界观").tag(1)
                            Text("情节").tag(2)
                            Text("参考偏好").tag(3)
                        }
                        Button("加入草案") {
                            let fields = [$working.characters, $working.world, $working.plot, $working.preferences]
                            let field = fields[category]
                            field.wrappedValue = [field.wrappedValue, excerpt].filter { !$0.isEmpty }.joined(separator: "\n")
                            excerpt = ""
                        }
                        Button("舍弃摘录") { excerpt = "" }
                    }
                }
                Section("新书资料 · 建书时必填") {
                    TextField("书名", text: $working.title)
                    TextField("作者", text: $working.author)
                }
                Section("长期创作约定 · 留空排除，含栏目标题限 4000 字") {
                    projectField("人物", $working.characters)
                    projectField("世界观", $working.world)
                    projectField("情节", $working.plot)
                    projectField("参考偏好", $working.preferences)
                }
                Section("仅管理员可见，不发布正文") {
                    Button("保存草案") { Task { await changeProject(confirm: false) } }
                        .disabled(working == project || !excerpt.isEmpty)
                    if working == project && project.revision > 0 && !project.title.isEmpty && !project.author.isEmpty &&
                        ![project.characters, project.world, project.plot, project.preferences].allSatisfy({ $0.isEmpty }) {
                        Button("确认建书") { confirmBook = true }.disabled(!excerpt.isEmpty)
                    }
                    if !error.isEmpty { Text(error).foregroundStyle(.red) }
                }
            }
            .disabled(busy)
            .navigationTitle("新书草案")
            .toolbar { Button(working == project ? "完成" : "放弃修改") { editingProject = false }.disabled(busy) }
            .confirmationDialog("确认创建《\(project.title)》并写入以上创作约定？", isPresented: $confirmBook, titleVisibility: .visible) {
                Button("创建并开始创作") { Task { await changeProject(confirm: true) } }
            }
        }
        .interactiveDismissDisabled(busy || working != project || !excerpt.isEmpty)
    }

    private func projectField(_ label: String, _ value: Binding<String>) -> some View {
        VStack(alignment: .leading) {
            Text(label).font(.caption).foregroundStyle(.secondary)
            TextField(label, text: value, axis: .vertical)
        }
    }

    private func changeProject(confirm: Bool) async {
        guard !busy, !active else { return }
        busy = true
        defer { busy = false }
        var body: [String: Any] = ["action": confirm ? "confirm" : "save", "revision": working.revision]
        if !confirm { body["draft"] = working.fields }
        do {
            let result: ProjectResult = try await AdminAPI.parityRequest("POST", path + "/project", body: body, token: token)
            project = result.project
            working = project
            error = ""
            if let session = result.session {
                editingProject = false
                enter(session)
            }
        } catch { self.error = error.localizedDescription }
    }

    private var planEditor: some View {
        NavigationStack {
            Form {
                Section("仅限本对话 · 可按书名分别填写") {
                    TextField("适用范围，如男主与妹妹相处时", text: $draft.scope)
                    TextField("借鉴，如嘴硬却会悄悄帮忙", text: $draft.keep, axis: .vertical)
                    TextField("排除，如家庭背景和控制欲", text: $draft.avoid, axis: .vertical)
                }
                Section {
                    if let plan, plan.expiresAt > 0 {
                        let end = Date(timeIntervalSince1970: plan.expiresAt / 1000)
                        Text(end <= Date() ? "已过期" : "有效至 " + end.formatted())
                    }
                    Picker("从保存时起", selection: $draft.days) {
                        Text("长期").tag(0)
                        ForEach([1, 7, 30], id: \.self) { days in Text("\(days) 天").tag(days) }
                    }
                    Button("保存档案") { Task { await updatePlan(clear: false) } }
                    if plan != nil {
                        Button("撤销档案（保留聊天记录）", role: .destructive) { Task { await updatePlan(clear: true) } }
                    }
                }
                if !error.isEmpty { Text(error).foregroundStyle(.red) }
            }
            .disabled(busy)
            .navigationTitle("参考档案")
            .toolbar { Button("取消") { editingPlan = false }.disabled(busy) }
        }
        .interactiveDismissDisabled(busy)
    }

    private func updatePlan(clear: Bool) async {
        guard !busy, !active else { return }
        busy = true
        defer { busy = false }
        var body: [String: Any] = ["plan": NSNull()]
        if !clear {
            let values: [String: Any] = ["keep": draft.keep, "avoid": draft.avoid, "scope": draft.scope, "days": draft.days]
            body["plan"] = values
        }
        do {
            let _: EmptyResponse = try await AdminAPI.parityRequest("PATCH", path, body: body, token: token)
            editingPlan = false
            await read()
        } catch { self.error = error.localizedDescription }
    }

    private var composer: some View {
        VStack(spacing: 10) {
            if allowSearch {
                ForEach($selection) { $item in
                    HStack {
                        Text(item.title).lineLimit(1)
                        TextField("目录序号（可选）", text: $item.ordinal).keyboardType(.numberPad).frame(width: 145)
                        Button("移除") { selection.removeAll { $0.id == item.id } }
                    }.font(.subheadline)
                }
            }
            TextField("聊聊你的想法…", text: $input, axis: .vertical)
                .lineLimit(1...5).textFieldStyle(.roundedBorder)
                .onChange(of: input) { _, value in
                    if allowSearch && value.hasSuffix("@") { input = String(value.dropLast()); picking = true }
                }
            HStack {
                Button("@ 引用") { picking = true }.disabled(!allowSearch || selection.count >= 3)
                Toggle("允许查书", isOn: $allowSearch).fixedSize()
                Spacer()
                if active {
                    Button("停止") { Task { await cancel() } }
                } else {
                    Button("发送") { Task { await send() } }
                        .disabled(input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                }
            }
        }.padding().disabled(busy)
    }

    private var picker: some View {
        NavigationStack {
            List(books) { book in
                Button(book.title + " · " + book.author) {
                    selection.append(LibrarySelection(id: book.id, title: book.title))
                    picking = false
                }.disabled(selection.count >= 3 || selection.contains { $0.id == book.id })
            }
            .searchable(text: $query, prompt: "书名、作者或简介")
            .navigationTitle("引用书库作品")
            .toolbar { Button("完成") { picking = false } }
            .task(id: query) {
                books = []
                do {
                    try await Task.sleep(for: .milliseconds(250))
                    let result: Books = try await AdminAPI.parityRequest("GET", root + "/books?" + HomeView.query(["q": query]), token: token)
                    if !Task.isCancelled { books = result.books }
                } catch { if !Task.isCancelled { self.error = error.localizedDescription; picking = false } }
            }
        }
    }

    private func switchTo(_ item: LibrarySession?) {
        project = LibraryProject(); plan = nil; planReady = false
        current = item
        turns = []; more = false; input = ""; selection = []; error = ""; pending = nil
        if item != nil { Task { await read() } }
    }

    private func refresh() async {
        do {
            let result: Sessions = try await AdminAPI.parityRequest("GET", root + "/sessions", token: token)
            sessions = result.sessions
            workspaces = result.workspaces ?? []
            current = sessions.first { $0.id == current?.id } ?? current
            error = ""
            await read()
        } catch { self.error = error.localizedDescription }
    }

    private func read(older: Bool = false) async {
        guard let id = current?.id else { return }
        let suffix = older ? "?before=" + (turns.first?.cursor ?? "") : ""
        do {
            let page: Page = try await AdminAPI.parityRequest("GET", path + suffix, token: token)
            guard !Task.isCancelled, current?.id == id else { return }
            if !older { plan = page.session.plan; project = page.session.project ?? LibraryProject(); planReady = true }
            turns = page.turns + (older ? turns : [])
            more = page.more
            error = ""
        } catch { if !Task.isCancelled && current?.id == id { self.error = error.localizedDescription } }
    }

    private func send() async {
        guard !busy, !active else { return }
        let command = input.filter { !$0.isWhitespace }
        if current?.workspaceId != nil, planReady,
           command.range(of: #"^(?:好(?:了|啦|的)?[，,]?)?(?:我们)?(?:就用这个故事[，,]?)?(?:正式开始写书|正式建书|从项目正式建书)(?:吧|啦)?[。！!]*$"#, options: .regularExpression) != nil {
            showingLaunch = true
            input = ""
            return
        }
        busy = true
        defer { busy = false }
        do {
            let refs: [[String: Any]] = (allowSearch ? selection : []).map {
                ["novelId": $0.id, "ordinal": $0.ordinal.isEmpty ? 0 : Int($0.ordinal) ?? -1]
            }
            var body: [String: Any] = ["content": input, "selection": refs, "useLibrary": allowSearch]
            let fingerprint = try JSONSerialization.data(withJSONObject: body, options: .sortedKeys)
            if pending != fingerprint { pending = fingerprint; requestID = UUID() }
            body["requestId"] = requestID.uuidString
            if current == nil {
                let created: LibrarySession = try await AdminAPI.parityRequest("POST", root + "/sessions", body: [:], token: token)
                current = created
            }
            let _: EmptyResponse = try await AdminAPI.parityRequest("POST", path + "/messages", body: body, token: token)
            input = ""; selection = []; pending = nil
            await refresh()
        } catch { self.error = error.localizedDescription }
    }

    private func cancel() async {
        guard let taskID = turns.last?.taskId else { return }
        do {
            let _: EmptyResponse = try await AdminAPI.parityRequest("POST", path + "/cancel", body: ["taskId": taskID], token: token)
            await read()
        } catch { self.error = error.localizedDescription }
    }

    private func mutate(delete: Bool) async {
        busy = true
        defer { busy = false }
        do {
            let _: EmptyResponse = try await AdminAPI.parityRequest(delete ? "DELETE" : "PATCH", path,
                body: delete ? nil : ["title": title], token: token)
            if delete { switchTo(nil) }
            await refresh()
        } catch { self.error = error.localizedDescription }
    }
}

private struct LibraryLaunchView: View {
    private struct Choice: Decodable, Identifiable {
        let id, kind, title: String
        let revision: Int
        let versions: [Int]
    }
    private struct Receipt: Decodable { let token, title: String }
    private struct Catalog: Decodable { let options: [Choice]; let books: [Receipt] }
    private struct Material: Decodable {
        let destination, title, content, usage: String
        let revision: Int
    }
    private struct Preview: Decodable {
        let token, title, author, description, rating, brief: String
        let warnings: [String]
        let items: [Material]
    }
    private struct Created: Decodable { let session: AIAgentSession }

    let token: String
    let path: String
    let workspace: String
    let enter: (AIAgentSession) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var catalog: Catalog?
    @State private var preview: Preview?
    @State private var versions: [String: Int] = [:]
    @State private var title = ""
    @State private var author = ""
    @State private var summary = ""
    @State private var brief = ""
    @State private var busy = false
    @State private var error = ""

    var body: some View {
        NavigationStack {
            Form {
                if busy { ProgressView() }
                if !error.isEmpty {
                    Section {
                        Text(error)
                        Button("重新选择资料") { Task { await run("list") } }
                    }
                }
                if let preview { verification(preview) }
                else if let catalog { editor(catalog) }
            }
            .disabled(busy)
            .navigationTitle(preview == nil ? "从项目正式建书" : "确认建书内容")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
            }
            .interactiveDismissDisabled(busy)
            .task { await run("list") }
        }
    }

    @ViewBuilder private func editor(_ page: Catalog) -> some View {
        if !page.books.isEmpty {
            Section("已有作品") {
                ForEach(page.books, id: \.token) { book in
                    Button("继续创作《\(book.title)》") { Task { await run("open", book.token) } }
                }
            }
        }
        Section("仅管理员可见，保留项目和讨论") {
            TextField("书名", text: $title)
            TextField("作者", text: $author)
            TextField("简介", text: $summary, axis: .vertical)
            TextField("补充创作约定", text: $brief, axis: .vertical)
        }
        Section("选择项目资料") {
            Text("已确定的设定写入创作约定，放不下的转为作品记忆。试写仅存草稿。长期参考改版或停用后停止引用。")
                .font(.footnote).foregroundStyle(.secondary)
            ForEach(page.options) { item in
                Toggle(item.kind + " · " + item.title, isOn: Binding(
                    get: { versions[item.id] != nil },
                    set: { versions[item.id] = $0 ? item.revision : nil }
                ))
                if versions[item.id] != nil && item.versions.count > 1 {
                    Picker("试写版本", selection: Binding(
                        get: { versions[item.id] ?? item.revision },
                        set: { versions[item.id] = $0 }
                    )) {
                        ForEach(item.versions, id: \.self) { v in Text("第 \(v) 版").tag(v) }
                    }
                }
            }
        }
        Button("预览建书内容") { Task { await run("preview") } }
            .disabled(title.isEmpty || author.isEmpty || (brief.isEmpty && versions.isEmpty))
    }

    @ViewBuilder private func verification(_ value: Preview) -> some View {
        Section("《\(value.title)》 · \(value.author)") {
            Text(value.rating == "restricted" ? "限制级 · 仅管理员可见" : "未分级 · 仅管理员可见")
            Text(value.description.isEmpty ? "暂无简介" : value.description)
            ForEach(value.warnings, id: \.self) { warning in Text(warning) }
        }
        if !value.brief.isEmpty { Section("创作约定") { Text(value.brief) } }
        ForEach(value.items.indices, id: \.self) { index in
            let item = value.items[index]
            Section("\(item.destination) · \(item.title) · 第 \(item.revision) 版") {
                Text(item.content)
                if !item.usage.isEmpty { Text(item.usage).font(.footnote) }
            }
        }
        Section("保留原项目，不发布章节") {
            Button("返回修改") { preview = nil; error = "" }
            Button("确认建书并进入作品助手") { Task { await run("confirm", value.token) } }
        }
    }

    @MainActor private func run(_ action: String, _ receipt: String = "") async {
        guard !busy else { return }
        busy = true
        error = ""
        defer { busy = false }
        var body: [String: Any] = ["action": action, "workspaceId": workspace]
        do {
            switch action {
            case "list":
                versions = [:]
                preview = nil
                catalog = nil
                let page: Catalog = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                catalog = page
            case "preview":
                body["title"] = title
                body["author"] = author
                body["description"] = summary
                body["brief"] = brief
                let picks: [[String: Any]] = (catalog?.options ?? []).compactMap { item in
                    guard let v = versions[item.id] else { return nil }
                    return ["id": item.id, "revision": item.revision, "version": v]
                }
                body["picks"] = picks
                let value: Preview = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                preview = value
            default:
                body["token"] = receipt
                let created: Created = try await AdminAPI.parityRequest("POST", path, body: body, token: token)
                enter(created.session)
            }
        } catch { self.error = error.localizedDescription }
    }
}
