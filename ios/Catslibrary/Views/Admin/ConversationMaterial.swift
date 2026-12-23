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
}

struct ConversationMaterialEditor: View {
    let material: ConversationMaterial
    @Binding var input: String
    var canInsert = true
    @Environment(\.dismiss) private var dismiss
    @State private var text = ""
    @State private var importing = false
    @State private var initialized = false
    @State private var error: String?

    private var result: String {
        ConversationReferencePolicy.appending(text, label: material.title, to: input)
    }

    var body: some View {
        let message = result
        return NavigationStack {
            AgentPanelPage {
                AgentPanelHeading(material.title, detail: "内容加入输入框后可以继续编辑，点发送才会提交。")
                if material.importsFile {
                    Button("选择纯文本或 Markdown 文件", systemImage: "doc") { importing = true }
                        .buttonStyle(AgentPanelButtonStyle())
                }
                if !canInsert { AgentPanelNotice("请先核对待发送的消息。") }
                if let error { AgentPanelNotice(error, isError: true) }
                AgentPanelField("选段") {
                    TextField("粘贴或编辑文字", text: $text, axis: .vertical).lineLimit(5...14)
                }
                if message.utf16.count > 8000 {
                    AgentPanelNotice("超出消息长度，请删减选段后再加入。", isError: true)
                }
                Text("合并后 \(message.utf16.count) / 8000")
                    .font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                Button("加入输入框") {
                    input = message
                    dismiss()
                }
                .buttonStyle(AgentPanelButtonStyle(prominent: true))
                .disabled(!canInsert || !ConversationReferencePolicy.canInsert(text, result: message))
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
            }
            .onAppear {
                guard !initialized else { return }
                initialized = true
                text = material.text
            }
            .fileImporter(isPresented: $importing,
                          allowedContentTypes: [.plainText, UTType(filenameExtension: "md") ?? .plainText]) { selection in
                do {
                    let url = try selection.get()
                    let scoped = url.startAccessingSecurityScopedResource()
                    defer { if scoped { url.stopAccessingSecurityScopedResource() } }
                    let file = try FileHandle(forReadingFrom: url)
                    defer { try? file.close() }
                    let data = try file.read(upToCount: 256_001) ?? Data()
                    guard data.count <= 256_000, let value = String(data: data, encoding: .utf8),
                          !value.contains("\0") else {
                        error = "请选择不超过 256 KB 的 UTF-8 文本文件，或直接粘贴选段。"
                        return
                    }
                    text = value
                    error = nil
                } catch { self.error = "无法读取文档，请重新选择或粘贴选段。" }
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
    @FocusState private var focused: Bool

    var body: some View {
        if let item = Binding($quote) {
            HStack(alignment: .top, spacing: 8) {
                Capsule().fill(AppTheme.primary).frame(width: 3)
                if editing {
                    TextField("编辑引用", text: item.text, axis: .vertical)
                        .lineLimit(1...4).focused($focused)
                        .onAppear { focused = true }
                        .onSubmit { editing = false }
                    Button("完成") { editing = false }.frame(minHeight: 44)
                } else {
                    Button { editing = true } label: {
                        Text(verbatim: item.wrappedValue.text)
                            .lineLimit(2).multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                            .contentShape(Rectangle())
                    }
                    .accessibilityHint("轻点编辑引用")
                }
                Button { editing = false; quote = nil } label: {
                    Image(systemName: "xmark").frame(width: 44, height: 44)
                }.accessibilityLabel("移除引用")
            }
            .fixedSize(horizontal: false, vertical: true)
            .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
            .buttonStyle(.plain).padding(.leading, 8)
            .onDisappear { editing = false }
        }
    }
}

extension ScrollGeometry {
    var conversationAwayFromEnd: Bool {
        ConversationScroll.awayFromEnd(
            content: Double(contentSize.height),
            viewport: Double(containerSize.height - contentInsets.top - contentInsets.bottom),
            visibleEnd: Double(visibleRect.maxY)
        )
    }
}
