import SwiftUI

private let inspirationPath = "/api/ai/agent/library/inspirations"
private let categories = ["人物", "情节", "世界观", "句子", "写作手法", "其他"]

struct Inspiration: Identifiable, Decodable, Equatable {
    var id = UUID().uuidString
    var revision = 0
    var category = "其他"
    var title: String
    var content: String
    var origin: String

    init(_ text: String = "", origin: String = "") {
        content = text
        title = String(text.split(whereSeparator: \.isNewline).first?.prefix(24) ?? "")
        self.origin = String(origin.prefix(70))
    }
}

private struct InspirationProject: Decodable, Identifiable {
    let id: String
    let title: String
}

struct InspirationButton: View {
    let text: String
    let origin: String
    let token: String
    @State private var savedText: String?
    @State private var idea: Inspiration?

    var body: some View {
        Button(savedText == text ? "已收藏" : "收藏灵感", systemImage: savedText == text ? "bookmark.fill" : "bookmark") { idea = Inspiration(text, origin: origin) }
            .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
            .sheet(item: $idea) { draft in
                InspirationEditor(token: token, original: draft) { _ in savedText = draft.content }
            }
    }
}

struct InspirationsView: View {
    private struct Page: Decodable {
        let items: [Inspiration]
        let workspaces: [InspirationProject]
    }
    let token: String
    @Environment(\.dismiss) private var dismiss
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var page: Page?
    @State private var query = ""
    @State private var category = ""
    @State private var editing: Inspiration?
    @State private var error: String?
    @State private var notice: String?
    @State private var generation = 0

    private var results: [Inspiration] {
        (page?.items ?? []).filter { item in
            (category.isEmpty || category == item.category) &&
            (query.isEmpty || [item.title, item.content, item.origin].contains { $0.localizedCaseInsensitiveContains(query) })
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Picker("分类", selection: $category) {
                    Text("全部").tag("")
                    ForEach(categories, id: \.self) { Text($0).tag($0) }
                }.themedMenuPicker()
                if let notice { AgentPanelNotice(notice) }
                if let error {
                    AgentPanelNotice(error, isError: true)
                    Button("重新加载") { generation += 1 }
                } else if let page {
                    if results.isEmpty {
                        AgentPanelNotice(page.items.isEmpty ? "点右上角加号记下灵感，也可以从对话和手稿中收藏。" : "没有匹配的灵感。")
                    }
                    ForEach(Array(results.enumerated()), id: \.element.id) { index, item in
                        Button { editing = item } label: {
                            VStack(alignment: .leading, spacing: 6) {
                                Text(item.category + (item.origin.isEmpty ? "" : " · " + item.origin))
                                    .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                                Text(item.title).font(.system(.headline, design: .serif))
                                Text(item.content).lineLimit(3)
                            }.foregroundStyle(ReadingSpace.ink)
                        }.readingSpaceEntrance(index)
                    }.id([category, query])
                } else { ProgressView("加载灵感") }
            }
            .scrollContentBackground(.hidden)
            .background(ReadingSpace.paper)
            .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: [category, query])
            .searchable(text: $query, prompt: "标题、正文或来源")
            .navigationTitle("灵感收藏")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } }
                ToolbarItem(placement: .primaryAction) {
                    Button("新建灵感", systemImage: "plus") { editing = Inspiration() }
                }
            }
            .sheet(item: $editing) { item in
                InspirationEditor(token: token, original: item, projects: page?.workspaces ?? []) { message in
                    notice = message
                    generation += 1
                }
            }
            .task(id: generation) {
                error = nil
                page = nil
                do {
                    let result: Page = try await AdminAPI.parityRequest("GET", inspirationPath, token: token)
                    guard !Task.isCancelled, APIClient.shared.token == token else { return }
                    page = result
                } catch {
                    if !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
                }
            }
        }
    }
}

struct InspirationEditor: View {
    private struct Receipt: Decodable {
        let id: String
        let existing: Bool?
    }
    let token: String
    let original: Inspiration
    fileprivate var projects: [InspirationProject]
    let completed: (String) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var item: Inspiration
    @State private var selection: TextSelection?
    @State private var project = ""
    @State private var kind = "情节"
    @State private var deleting = false
    @State private var busy = false
    @State private var error: String?

    init(token: String, original: Inspiration, completed: @escaping (String) -> Void = { _ in }) {
        self.init(token: token, original: original, projects: [], completed: completed)
    }

    fileprivate init(token: String, original: Inspiration, projects: [InspirationProject], completed: @escaping (String) -> Void) {
        self.token = token
        self.original = original
        self.projects = projects
        self.completed = completed
        _item = State(initialValue: original)
    }

    private var valid: Bool {
        !item.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        !item.content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        item.title.utf16.count <= 100 && item.content.utf16.count <= 4000 && item.origin.utf16.count <= 160
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    TextField("标题（最多 100）", text: $item.title)
                    Picker("分类", selection: $item.category) {
                        ForEach(categories, id: \.self) { Text($0).tag($0) }
                    }.themedMenuPicker()
                    TextField("来源（选填，最多 160）", text: $item.origin)
                } footer: { Text("个人收藏最多 200 条，不会自动提供给创作 AI。") }
                Section("正文 · \(item.content.utf16.count) / 4000") {
                    TextEditor(text: $item.content, selection: $selection)
                        .frame(minHeight: 180).accessibilityLabel("灵感正文")
                    if let selection, case .selection(let range) = selection.indices, !range.isEmpty {
                        let excerpt = String(item.content[range])
                        Button("仅保留选段") {
                            self.selection = nil
                            item.content = excerpt
                            if item.title == original.title { item.title = Inspiration(excerpt).title }
                        }
                    }
                    if item.content != original.content && !original.content.isEmpty {
                        Button("还原原文") { selection = nil; item.content = original.content }
                    }
                }
                if !valid { AgentPanelNotice("请填写标题和正文，并检查长度。长文可选中一段后仅保留选段。") }
                if let error { AgentPanelNotice(error, isError: true) }
                if busy { ProgressView() }
                if original.revision > 0 {
                    Section("复制到项目") {
                        if projects.isEmpty {
                            Text("可先在书库对话中创建项目。")
                        } else {
                            Picker("项目", selection: $project) {
                                Text("请选择").tag("")
                                ForEach(projects) { Text($0.title).tag($0.id) }
                            }.themedMenuPicker()
                            Picker("资料类型", selection: $kind) {
                                ForEach(["人物", "世界观", "故事背景", "情节", "项目记忆", "临时试写"], id: \.self) { Text($0).tag($0) }
                            }.themedMenuPicker()
                            Text("标题和正文将作为独立的待讨论资料，项目 AI 可使用。之后的修改互不影响。").font(.footnote)
                            Button(item == original ? "复制到项目" : "请先保存修改") { Task { await submit("copy") } }
                                .disabled(project.isEmpty || item != original)
                        }
                    }
                    Button("删除收藏", role: .destructive) { deleting = true }
                        .confirmationDialog("仅删除个人收藏，保留项目副本", isPresented: $deleting, titleVisibility: .visible) {
                            Button("删除收藏", role: .destructive) { Task { await submit("delete") } }
                        }
                }
            }
            .disabled(busy)
            .navigationTitle(original.revision == 0 ? "收藏灵感" : "编辑灵感")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await submit("save") } }.disabled(!valid || busy)
                }
            }
        }.interactiveDismissDisabled(busy || item != original)
    }

    private func submit(_ action: String) async {
        guard !busy, APIClient.shared.token == token else { return }
        busy = true
        defer { busy = false }
        error = nil
        var body: [String: Any] = ["action": action, "id": item.id, "revision": item.revision]
        if action == "save" {
            body["title"] = item.title
            body["content"] = item.content
            body["origin"] = item.origin
            body["category"] = item.category
        } else if action == "copy" {
            body["workspaceId"] = project
            body["kind"] = kind
        }
        do {
            let result: Receipt = try await AdminAPI.parityRequest("POST", inspirationPath, body: body, token: token)
            guard !Task.isCancelled, APIClient.shared.token == token else { return }
            completed(action == "copy" ? (result.existing == true ? "项目中已有这份资料。" : "已复制到项目。") :
                      (action == "delete" ? "已删除收藏。" : "已保存灵感。"))
            dismiss()
        } catch { self.error = AppCopy.friendlyError(error) }
    }
}
