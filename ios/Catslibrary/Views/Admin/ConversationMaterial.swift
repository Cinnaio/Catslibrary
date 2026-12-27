import SwiftUI
import CatslibraryCore
import UniformTypeIdentifiers

/// A local, editable excerpt. It only reaches the server when the user sends
/// the composed message, through the existing draft and retry mechanism.
struct ConversationMaterial: Identifiable {
    let id = UUID()
    var title: String
    var text = ""
    var importsFile = false

    static func readDocument(_ url: URL) throws -> String {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let file = try FileHandle(forReadingFrom: url)
        defer { try? file.close() }
        let data = try file.read(upToCount: 256_001) ?? Data()
        guard data.count <= 256_000, let value = String(data: data, encoding: .utf8),
              !value.contains("\0") else {
            throw CocoaError(.fileReadCorruptFile)
        }
        return value
    }
}

struct ConversationMaterialEditor: View {
    let material: ConversationMaterial
    @Binding var input: String
    var canInsert = true
    var onInsert: () -> Void = {}
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var fileName: String?
    @State private var importing = false
    @State private var initialized = false
    @State private var error: String?

    @State private var discard = false
    private var changed: Bool { initialized && text != material.text }

    private func cancel() {
        if changed { discard = true } else { dismiss() }
    }

    private var result: String {
        ConversationReferencePolicy.appending(text, label: material.title, to: input)
    }

    var body: some View {
        let message = result
        return NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                if material.importsFile {
                    Button {
                        importing = true
                    } label: {
                        Label(fileName ?? "选择纯文本或 Markdown 文件", systemImage: "doc")
                            .lineLimit(2).frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                    }
                }
                if !canInsert { AgentPanelNotice("请先核对待发送的消息。") }
                if let error { AgentPanelNotice(error, isError: true) }
                TextEditor(text: $text)
                    .scrollContentBackground(.hidden)
                    .scrollDismissesKeyboard(.interactively)
                    .font(.body).lineSpacing(4)
                    .accessibilityLabel("选段")
                    .overlay(alignment: .topLeading) {
                        if text.isEmpty {
                            Text("粘贴或编辑文字…").foregroundStyle(.tertiary)
                                .padding(.top, 8).padding(.leading, 5)
                                .allowsHitTesting(false).accessibilityHidden(true)
                        }
                    }
                if message.utf16.count > 8000 {
                    AgentPanelNotice("超出消息长度，请删减选段后再加入。", isError: true)
                }
                AppAdaptiveRow(spacing: 8) {
                    Text("加入后可编辑，发送时才提交。")
                    Spacer(minLength: 0)
                    Text("合并后 \(message.utf16.count) / 8000").monospacedDigit()
                }
                .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
            }
            .padding(.horizontal, 20).padding(.bottom, 12)
            .frame(maxWidth: 760).frame(maxWidth: .infinity)
            .background(ReadingSpace.profilePaper)
            .tint(AppTheme.primary)
            .navigationTitle(material.title).navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消", action: cancel) }
                ToolbarItem(placement: .confirmationAction) {
                    Button("加入") { input = message; onInsert(); dismiss() }
                        .accessibilityLabel("加入输入框")
                        .disabled(!canInsert || !ConversationReferencePolicy.canInsert(text, result: message))
                }
            }
            .onAppear {
                guard !initialized else { return }
                initialized = true
                text = material.text
            }
            .interactiveDismissDisabled(changed)
            .accessibilityAction(.escape) { cancel() }
            .confirmationDialog("放弃尚未加入的文字？", isPresented: $discard, titleVisibility: .visible) {
                Button("放弃修改", role: .destructive) { dismiss() }
                Button("继续编辑", role: .cancel) {}
            }
            .fileImporter(isPresented: $importing,
                          allowedContentTypes: [.plainText, UTType(filenameExtension: "md") ?? .plainText]) { selection in
                do {
                    let url = try selection.get()
                    let value = try ConversationMaterial.readDocument(url)
                    fileName = url.lastPathComponent
                    text = value
                    error = nil
                } catch { self.error = "请选择不超过 256 KB 的 UTF-8 文本文件，或直接粘贴选段。" }
            }
        }
    }
}

extension AIAgentQuote {
    func composed(with input: String) -> String {
        ConversationReferencePolicy.compose(input, quoting: text, label: label)
    }
}

struct ConversationQuoteBar: View {
    @Binding var quote: AIAgentQuote?
    @State private var editing = false
    @FocusState.Binding var focus: ConversationInputFocus?

    var body: some View {
        if let item = Binding($quote) {
            HStack(alignment: .top, spacing: 8) {
                Capsule().fill(AppTheme.primary).frame(width: 3)
                if editing {
                    TextField("编辑引用", text: item.text, axis: .vertical)
                        .lineLimit(1...4).focused($focus, equals: .quote)
                        .onAppear { focus = .quote }
                        .onSubmit { editing = false; focus = .message }
                    Button("完成") { editing = false; focus = .message }.frame(minHeight: 44)
                } else {
                    Button { editing = true } label: {
                        Text(verbatim: item.wrappedValue.text)
                            .lineLimit(2).multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityHint("轻点编辑引用")
                }
                Button { editing = false; quote = nil; focus = .message } label: {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }.accessibilityLabel("移除引用")
            }
            .fixedSize(horizontal: false, vertical: true)
            .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
            .buttonStyle(.plain).padding(.leading, 8)
            .onChange(of: focus) { _, value in if value != .quote { editing = false } }
            .onDisappear { editing = false }
        }
    }
}

extension ScrollGeometry {
    var conversationEnd: ConversationScroll.End {
        ConversationScroll.end(
            content: Double(contentSize.height),
            viewport: Double(containerSize.height - contentInsets.top - contentInsets.bottom),
            visibleEnd: Double(contentOffset.y + containerSize.height - contentInsets.bottom)
        )
    }
}
