import SwiftUI
import CatslibraryCore

struct AgentMarkdownView: View {
    let content: String
    var citations: Set<Int> = []
    var quoteTarget: Binding<AIAgentQuote?>? = nil

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(AgentMarkdown.blocks(content).enumerated()), id: \.offset) { _, block in
                AgentMarkdownBlockView(quoteTarget: quoteTarget, block: block, citations: citations)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }
}

private struct AgentMarkdownBlockView: View {
    var quoteTarget: Binding<AIAgentQuote?>? = nil
    let block: AgentMarkdownBlock
    let citations: Set<Int>
    var streaming = false
    var cursor = false

    var body: some View {
        switch block {
        case .paragraph(let text):
            inlineView(text, spacing: 6).lineSpacing(6).fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let text):
            inlineView(text, style: level <= 2 ? .title3 : .headline, bold: true).font(level <= 2 ? .title3.weight(.semibold) : .headline)
                .padding(.top, 4)
                .accessibilityAddTraits(.isHeader)
        case .item(let marker, let text, let indent):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: marker).foregroundStyle(AppTheme.textSecondary)
                inlineView(text, spacing: 4).frame(maxWidth: .infinity, alignment: .leading).lineSpacing(4)
            }
            .padding(.leading, CGFloat(indent) * 12)
        case .quote(let text):
            HStack(spacing: 12) {
                Capsule().fill(ReadingSpace.profileLine).frame(width: 2)
                inlineView(text, spacing: 4, secondary: true).foregroundStyle(AppTheme.textSecondary).lineSpacing(4)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .fixedSize(horizontal: false, vertical: true)
        case .code(let language, let text):
            VStack(alignment: .leading, spacing: 8) {
                if !language.isEmpty { Text(verbatim: language).font(.caption).foregroundStyle(AppTheme.textSecondary) }
                ScrollView(.horizontal) { Text(verbatim: text).font(.system(.callout, design: .monospaced)).padding(12) }
                    .background(AppTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12))
            }
        case .table(let rows):
            ScrollView(.horizontal) {
                Grid(alignment: .topLeading, horizontalSpacing: 16, verticalSpacing: 10) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { rowIndex, row in
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                inlineView(cell, bold: rowIndex == 0, tableCell: true).fontWeight(rowIndex == 0 ? .semibold : .regular)
                                    .frame(minWidth: 80, maxWidth: 260, alignment: .leading)
                            }
                        }
                    }
                }.padding(12)
            }
            .background(AppTheme.surfaceSecondary, in: RoundedRectangle(cornerRadius: 12))
        case .rule:
            Divider()
        }
    }

    @ViewBuilder private func inlineView(_ text: String, style: UIFont.TextStyle = .body, spacing: CGFloat = 0,
                                         secondary: Bool = false, bold: Bool = false, tableCell: Bool = false) -> some View {
        let (value, groups) = inline(text, allowsCursor: !tableCell)
        if groups.isEmpty && (quoteTarget == nil || tableCell) {
            Text(value)
        } else {
            CitationText(value: value, groups: groups, streaming: streaming, style: style,
                         spacing: spacing, secondary: secondary, bold: bold, quoteTarget: tableCell ? nil : quoteTarget)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private func inline(_ text: String, allowsCursor: Bool) -> (AttributedString, [CitationGroup]) {
        var value = (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
            ?? AttributedString(text)
        // Inline images are never fetched. Root-relative citations stay on the configured site.
        let links = value.runs.compactMap { run -> (Range<AttributedString.Index>, URL)? in
            guard let link = run.link else { return nil }
            return (run.range, link)
        }
        for (range, link) in links {
            let resolved: URL?
            if ["https", "http", "mailto"].contains(link.scheme?.lowercased() ?? "") {
                resolved = link
            } else if link.scheme == nil, link.host == nil, link.absoluteString.hasPrefix("/"),
                      !link.absoluteString.hasPrefix("//"), let base = ServerConfig.shared.baseURL {
                resolved = APIRequestURL.resolve(link.absoluteString, relativeTo: base)
            } else {
                resolved = nil
            }
            value[range].link = resolved
            if resolved != nil {
                value[range].swiftUI.foregroundColor = AppTheme.primary
            }
        }
        var protected: [NSRange] = []
        if (streaming || !citations.isEmpty) && text.contains("[") {
            var offset = 0
            for run in value.runs {
                let count = String(value[run.range].characters).utf16.count
                if run.link != nil || run.inlinePresentationIntent?.contains(.code) == true {
                    protected.append(NSRange(location: offset, length: count))
                }
                offset += count
            }
        }
        if streaming {
            // Render labels only until the final message resolves its source receipts.
            value.link = nil
            if cursor && allowsCursor {
                var caret = AttributedString("\u{2060}▏")
                caret.swiftUI.foregroundColor = AppTheme.primary.opacity(0.65)
                value.append(caret)
            }
        }
        guard streaming || !citations.isEmpty else { return (value, []) }
        let groups = CitationGroup.parse(String(value.characters), available: streaming ? Set(1...12) : citations, excluding: protected)
        return (value, groups)
    }
}

/// Commit only complete paragraphs. Blank lines in fenced code stay in the mutable tail.
struct ConversationTextBuffer {
    private(set) var shown = ""
    private var tail = ""
    private var stable: [AgentMarkdownBlock] = []
    private(set) var blocks: [AgentMarkdownBlock] = []

    mutating func advance(to target: String, immediate: Bool) {
        if !target.hasPrefix(shown) { self = Self() }
        let remaining = target.dropFirst(shown.count)
        guard !remaining.isEmpty else { return }
        // A reconnect jumps to the snapshot. Normal chunks catch up within a few frames.
        let count = remaining.count
        let pace = shown.utf8.count < 300 ? 4 : 3
        let chunk = remaining.prefix(immediate || count > 160 ? count : max(1, (count + pace - 1) / pace))
        shown += chunk
        tail += chunk
        if chunk.contains("\n") && !tail.contains("~~~") && !tail.contains("\u{60}\u{60}\u{60}"),
           let boundary = tail.range(of: "\n\n", options: .backwards) {
            stable += AgentMarkdown.blocks(String(tail[..<boundary.lowerBound]))
            tail = String(tail[boundary.upperBound...])
        }
        blocks = stable + AgentMarkdown.blocks(Self.visibleTail(tail))
    }

    static func visibleTail(_ raw: String) -> String {
        guard !raw.contains("\u{60}\u{60}\u{60}") && !raw.contains("~~~") else { return raw }
        var value = raw
        // Suppress incomplete footnotes and link destinations rather than exposing a raw URL.
        if let bracket = value.lastIndex(of: "[") {
            let suffix = value[bracket...]
            if suffix.contains("](") && !suffix.contains(")"), let close = suffix.firstIndex(of: "]") {
                value = String(value[..<bracket]) + String(value[value.index(after: bracket)..<close])
            } else if !suffix.contains("]") && suffix.count <= 64 && !suffix.contains("\n") {
                value.removeSubrange(bracket...)
            }
        }
        if value.hasSuffix("*") && !value.hasSuffix("**") { value.removeLast() }
        if value.components(separatedBy: "**").count.isMultiple(of: 2) {
            if value.hasSuffix("**") { value.removeLast(2) } else { value += "**" }
        }
        return value
    }
}

// Only live blocks skip unchanged renders. Completed replies carry a session-specific binding.
private struct StreamingBlock: View, Equatable {
    let block: AgentMarkdownBlock
    let cursor: Bool

    var body: some View {
        AgentMarkdownBlockView(block: block, citations: [], streaming: true, cursor: cursor)
    }
}

struct ConversationStreamText: View {
    let preview: String
    var running = true
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var buffer = ConversationTextBuffer()

    private var visibleBlocks: [AgentMarkdownBlock] {
        guard buffer.shown.isEmpty else { return buffer.blocks }
        var first = ConversationTextBuffer()
        first.advance(to: preview, immediate: reduceMotion || !running)
        return first.blocks
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // The first layout precedes the streaming task. Paint its first batch now,
            // using the same markup filtering and pacing as subsequent updates.
            let blocks = visibleBlocks
            ForEach(blocks.indices, id: \.self) { index in
                StreamingBlock(block: blocks[index],
                    cursor: running && !reduceMotion && index == blocks.count - 1)
                    .equatable()
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
        .task(id: preview) {
            while !Task.isCancelled && buffer.shown != preview {
                buffer.advance(to: preview, immediate: reduceMotion || !running)
                if buffer.shown == preview { break }
                let punctuation = buffer.shown.last.map { "。！？\n".contains($0) } ?? false
                do { try await Task.sleep(for: .milliseconds(punctuation ? 52 : 34)) } catch { return }
            }
        }
    }
}
