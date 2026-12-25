import SwiftUI
import UIKit
import CatslibraryCore

struct AdminCoverCandidateTools: View {
    let candidate: AiCoverCandidate
    let candidates: [AiCoverCandidate]
    let onSaved: () -> Void
    private let token: String?
    @Environment(\.dismiss) private var dismiss
    @State private var lettering: AdminCoverLettering
    @State private var mode = "排版"
    @State private var preview: AdminCoverLetteringPreview?
    @State private var comparison = ""
    @State private var question = ""
    @State private var presetID = ""
    @State private var presets: [AIAgentPreset] = []
    @State private var presetsUnavailable = false
    @State private var review = ""
    @State private var instruction = ""
    @State private var x = 0.18
    @State private var y = 0.18
    @State private var width = 0.45
    @State private var height = 0.35
    @State private var busy = false
    @State private var error: String?
    @State private var operationIDs: [String: String] = [:]

    init(candidate: AiCoverCandidate, candidates: [AiCoverCandidate], title: String, author: String, onSaved: @escaping () -> Void) {
        self.candidate = candidate; self.candidates = candidates; self.onSaved = onSaved
        token = APIClient.shared.token
        _lettering = State(initialValue: candidate.metadata?.lettering ?? AdminCoverLettering(title: String(title.prefix(100)), author: String(author.prefix(60))))
    }

    private var path: String { "candidates/" + ReaderMediaAPI.pathSegment(candidate.id) }
    private var validArea: Bool { x + width <= 1.00001 && y + height <= 1.00001 }

    var body: some View {
        NavigationStack {
            AgentPanelPage {
                AgentPanelHeading("封面精修")
                Picker("操作", selection: $mode) { ForEach(["排版", "看图比较", "局部改图"], id: \.self) { Text($0).tag($0) } }.themedMenuPicker().disabled(busy)
                if let error { AgentPanelNotice(error, isError: true) }
                if busy { ProgressView("正在处理…") }
                if mode == "排版" { letteringPanel }
                else if mode == "看图比较" { reviewPanel }
                else { editPanel }
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() }.disabled(busy) } }
            .interactiveDismissDisabled(busy)
            .task(id: mode) { if mode == "看图比较", presets.isEmpty { await loadPresets() } }
        }
    }

    private var letteringPanel: some View {
        AgentPanelSection("书名与作者") {
            AgentPanelNotice("从无字底图排版，确认后保存为新候选。")
            AgentPanelField("书名") { TextField("书名", text: $lettering.title, axis: .vertical) }
            AgentPanelField("作者") { TextField("作者", text: $lettering.author) }
            Picker("位置", selection: $lettering.layout) { Text("底部横排").tag("bottom"); Text("顶部横排").tag("top"); Text("右侧竖排").tag("vertical") }
            Picker("字重", selection: $lettering.style) { Text("宋体常规").tag("regular"); Text("宋体粗体").tag("bold") }
            Picker("字色", selection: $lettering.ink) { Text("暖白").tag("light"); Text("深墨").tag("dark") }
            Stepper("字号 \(lettering.size)%", value: $lettering.size, in: 65...145, step: 5)
            Button("预览排版") { Task { await letter(save: false) } }.buttonStyle(AgentPanelButtonStyle())
                .disabled(lettering.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || lettering.title.utf16.count > 100 || lettering.author.utf16.count > 60)
            if let preview {
                AppAdaptiveRow(spacing: 12) {
                    VStack(alignment: .leading) { coverImage(preview.dataUrl).frame(maxHeight: 280); Text("封面预览").font(.caption) }
                    VStack(alignment: .leading) { coverImage(preview.thumbnailUrl).frame(width: 72); Text("书架小图").font(.caption) }
                }
                Button("保存排版候选") { Task { await letter(save: true) } }.buttonStyle(AgentPanelButtonStyle(prominent: true))
            }
        }.disabled(busy).onChange(of: lettering) { _, _ in preview = nil }
    }

    private var reviewPanel: some View {
        AgentPanelSection("看图比较") {
            Picker("对照候选", selection: $comparison) {
                Text("仅看当前候选").tag("")
                ForEach(Array(candidates.enumerated()), id: \.element.id) { index, item in
                    if item.id != candidate.id { Text("候选 \(index + 1)").tag(item.id) }
                }
            }
            Picker("视觉模型", selection: $presetID) {
                Text("当前文本服务").tag("")
                ForEach(presets) { preset in Text(preset.name).tag(preset.id) }
            }
            if presetsUnavailable { Button("重新读取模型预设") { Task { await loadPresets() } }.buttonStyle(AgentPanelButtonStyle()) }
            AgentPanelNotice("请选择支持视觉输入的文本模型。")
            AgentPanelField("想请助手看什么（选填）") { TextField("构图、标题或书架辨识度", text: $question, axis: .vertical) }
            Button("查看图片并给出建议") { Task { await inspect() } }.buttonStyle(AgentPanelButtonStyle()).disabled(question.utf16.count > 800)
            if !review.isEmpty { Text(review).textSelection(.enabled) }
        }.disabled(busy).onChange(of: comparison) { _, _ in review = "" }.onChange(of: question) { _, _ in review = "" }
            .onChange(of: presetID) { _, _ in review = "" }
    }

    private var editPanel: some View {
        AgentPanelSection("局部改图") {
            coverImage(candidate.dataUrl)
                .overlay {
                    GeometryReader { proxy in
                        Rectangle().strokeBorder(.white, lineWidth: 2)
                            .frame(width: proxy.size.width * CGFloat(width), height: proxy.size.height * CGFloat(height))
                            .offset(x: proxy.size.width * CGFloat(x), y: proxy.size.height * CGFloat(y))
                    }.accessibilityHidden(true)
                }.frame(maxHeight: 280)
            areaSlider("左边距", value: $x, limits: 0...0.96)
            areaSlider("上边距", value: $y, limits: 0...0.96)
            areaSlider("宽度", value: $width, limits: 0.04...1)
            areaSlider("高度", value: $height, limits: 0.04...1)
            if !validArea { AgentPanelNotice("编辑框需要留在封面内。", isError: true) }
            AgentPanelField("框内要怎么改") { TextField("描述局部改动", text: $instruction, axis: .vertical) }
            Button("生成局部编辑候选") { Task { await edit() } }.buttonStyle(AgentPanelButtonStyle(prominent: true))
                .disabled(!validArea || instruction.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || instruction.utf16.count > 1600)
        }.disabled(busy)
    }

    private func areaSlider(_ label: String, value: Binding<Double>, limits: ClosedRange<Double>) -> some View {
        AgentPanelField("\(label) \(Int((value.wrappedValue * 100).rounded()))%") { Slider(value: value, in: limits, step: 0.01).accessibilityLabel(label) }
    }

    @ViewBuilder private func coverImage(_ value: String) -> some View {
        if let comma = value.firstIndex(of: ","), let data = Data(base64Encoded: String(value[value.index(after: comma)...])), let image = UIImage(data: data) {
            Image(uiImage: image).resizable().scaledToFit().accessibilityLabel("封面预览")
        }
    }

    private func receipt(_ key: String) -> String {
        if let existing = operationIDs[key] { return existing }
        let value = UUID().uuidString; operationIDs[key] = value; return value
    }

    private func run(_ action: () async throws -> Void) async {
        guard !busy else { return }; busy = true; error = nil
        defer { busy = false }
        do { try await action() } catch { if !Task.isCancelled { self.error = AppCopy.friendlyError(error) } }
    }

    private func letter(save: Bool) async {
        await run {
            guard let token else { throw CancellationError() }
            let encoder = JSONEncoder(); encoder.outputFormatting = .sortedKeys
            let encoded = try encoder.encode(lettering)
            let body: [String: Any] = ["novelId": candidate.novelId, "lettering": try JSONSerialization.jsonObject(with: encoded), "save": save]
            if save {
                let _: AdminCoverCandidateReceipt = try await AdminAPI.coverWorkspacePost(path + "/lettering", body: body, token: token, operationID: receipt(String(decoding: encoded, as: UTF8.self)))
                if !Task.isCancelled { onSaved(); dismiss() }
            } else { preview = try await AdminAPI.coverWorkspacePost(path + "/lettering", body: body, token: token) }
        }
    }

    private func loadPresets() async {
        guard let token else { return }
        presetsUnavailable = false
        do { presets = try await AdminAgentAPI(token: token).presets().filter(\.hasApiKey) }
        catch { if !Task.isCancelled { presetsUnavailable = true } }
    }

    private func inspect() async {
        await run {
            guard let token else { throw CancellationError() }
            let key = "inspect|\(comparison)|\(question)|\(presetID)"
            let result: AdminCoverVisualReview = try await AdminAPI.coverWorkspacePost("inspect", body: ["novelId": candidate.novelId,
                "candidateIds": [candidate.id] + (comparison.isEmpty ? [] : [comparison]), "question": question, "providerPresetId": presetID],
                token: token, operationID: receipt(key), timeout: 110)
            operationIDs.removeValue(forKey: key)
            review = result.review
        }
    }

    private func edit() async {
        await run {
            guard let token else { throw CancellationError() }
            let _: AdminCoverCandidateReceipt = try await AdminAPI.coverWorkspacePost(path + "/edit", body: ["novelId": candidate.novelId,
                "area": ["x": x, "y": y, "width": width, "height": height], "instruction": instruction],
                token: token, operationID: receipt("edit|\(x)|\(y)|\(width)|\(height)|\(instruction)"), timeout: 145)
            if !Task.isCancelled { onSaved(); dismiss() }
        }
    }
}

struct AdminCoverExcerptSheet: View {
    let novelID: String
    let onSave: (AdminCoverExcerpt?) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var chapters: [ChapterMeta] = []
    @State private var chapterID: String
    @State private var quote: String
    @State private var search = ""
    @State private var chapterBody = ""
    @State private var error: String?
    @State private var loading = false

    init(novelID: String, initial: AdminCoverExcerpt?, onSave: @escaping (AdminCoverExcerpt?) -> Void) {
        self.novelID = novelID; self.onSave = onSave
        _chapterID = State(initialValue: initial?.chapterId ?? "")
        _quote = State(initialValue: initial?.quote ?? "")
    }

    private var matches: [ChapterMeta] {
        chapters.filter { $0.id == chapterID || search.isEmpty || "\($0.order) \($0.title)".localizedCaseInsensitiveContains(search) }
    }
    private var cleanQuote: String { quote.trimmingCharacters(in: .whitespacesAndNewlines) }

    var body: some View {
        NavigationStack {
            AgentPanelPage {
                AgentPanelHeading("引用章节原文")
                AgentPanelNotice("选择适合公开封面的片段，避开希望留给读者的情节。可复制章内原文再粘贴到选段框。")
                if let error { AgentPanelNotice(error, isError: true); Button("重新读取目录") { Task { await loadChapters() } }.buttonStyle(AgentPanelButtonStyle()) }
                if loading && chapters.isEmpty { AppLoadingState("正在读取章节…", skeleton: .chapters) }
                AgentPanelField("搜索章节") { TextField("输入章号或标题", text: $search) }
                Picker("取材章节", selection: $chapterID) {
                    Text("选择本书章节").tag("")
                    ForEach(Array(matches.prefix(100))) { chapter in Text("\(chapter.order) · \(chapter.title)").tag(chapter.id) }
                    if let chapter = matches.dropFirst(100).first(where: { $0.id == chapterID }) { Text(chapter.title).tag(chapter.id) }
                }.themedMenuPicker()
                if matches.count > 100 { Text("可以搜索其余章节。 ").font(.footnote) }
                if !chapterBody.isEmpty {
                    DisclosureGroup("章内原文") { Text(chapterBody).textSelection(.enabled).padding(.top, 10) }
                }
                AgentPanelField("选中的原文（4 至 600 字）") { TextField("粘贴连续原文", text: $quote, axis: .vertical).lineLimit(3...8) }
                Button("使用这段原文") { onSave(AdminCoverExcerpt(chapterId: chapterID, quote: cleanQuote)); dismiss() }
                    .buttonStyle(AgentPanelButtonStyle(prominent: true)).disabled(chapterID.isEmpty || !(4...600).contains(cleanQuote.utf16.count) || !chapterBody.contains(cleanQuote))
                Button("清除选段") { onSave(nil); dismiss() }.buttonStyle(AgentPanelButtonStyle())
            }
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("关闭") { dismiss() } } }
            .task { await loadChapters() }
            .task(id: chapterID) { await loadBody(chapterID) }
            .onChange(of: chapterID) { _, _ in quote = "" }
        }
    }

    private func loadChapters() async {
        loading = true; error = nil
        defer { loading = false }
        do { chapters = try await AdminAPI.chapters(novelId: novelID) }
        catch { if !Task.isCancelled { self.error = AppCopy.friendlyError(error) } }
    }

    private func loadBody(_ id: String) async {
        chapterBody = ""
        guard !id.isEmpty else { return }
        do {
            let chapter = try await AdminAPI.chapterDetail(id: id)
            if !Task.isCancelled, chapterID == id, chapter.novelId == novelID { chapterBody = chapter.content }
        } catch { if !Task.isCancelled, chapterID == id { self.error = AppCopy.friendlyError(error) } }
    }
}
