import SwiftUI

private struct LibraryPlan: Decodable {
    var keep = ""
    var avoid = ""
    var scope = ""
    var days = 0
    var expiresAt: Double = 0
}
private struct LibrarySession: Decodable, Identifiable {
    let id, title: String
    let plan: LibraryPlan?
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
    let answer, error, step: String?
    let sources: [Source]
    let selection: Input
    var id: String { taskId }
    var active: Bool { status == "queued" || status == "running" }
}

struct LibraryChatView: View {
    private struct Sessions: Decodable { let sessions: [LibrarySession] }
    private struct Books: Decodable { let books: [LibraryBook] }
    private struct Page: Decodable { let session: LibrarySession; let turns: [LibraryTurn]; let more: Bool }
    private let root = "/api/ai/agent/library"
    let token: String
    @Environment(\.dismiss) private var dismiss
    @State private var sessions: [LibrarySession] = []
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
            .sheet(isPresented: $editingPlan) { planEditor }
            .sheet(isPresented: $picking) { picker }
            .alert("修改对话标题", isPresented: $rename) {
                TextField("标题", text: $title)
                Button("保存") { Task { await mutate(delete: false) } }
                Button("取消", role: .cancel) {}
            }
            .confirmationDialog("删除对话及全部消息？", isPresented: $remove, titleVisibility: .visible) {
                Button("删除", role: .destructive) { Task { await mutate(delete: true) } }
            }
        }
    }

    private var history: some View {
        Menu {
            Button("新对话") { switchTo(nil) }
            if current != nil {
                Button("参考档案") {
                    draft = plan ?? LibraryPlan()
                    editingPlan = true
                }.disabled(active || !planReady)
                Button("重命名") { title = current?.title ?? ""; rename = true }
                Button("删除", role: .destructive) { remove = true }
            }
            Section("历史对话") {
                ForEach(sessions) { item in
                    Button(item.title.isEmpty ? "未命名对话" : item.title) { switchTo(item) }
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
            if turn.tokens != "0" { Text("本轮 \(turn.tokens) tokens").font(.caption).foregroundStyle(.secondary) }
        }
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
        plan = nil; planReady = false
        current = item
        turns = []; more = false; input = ""; selection = []; error = ""; pending = nil
        if item != nil { Task { await read() } }
    }

    private func refresh() async {
        do {
            let result: Sessions = try await AdminAPI.parityRequest("GET", root + "/sessions", token: token)
            sessions = result.sessions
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
            if !older { plan = page.session.plan; planReady = true }
            turns = page.turns + (older ? turns : [])
            more = page.more
            error = ""
        } catch { if !Task.isCancelled && current?.id == id { self.error = error.localizedDescription } }
    }

    private func send() async {
        guard !busy, !active else { return }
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
