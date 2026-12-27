import SwiftUI
import CatslibraryCore

struct CitationSource: Identifiable {
    let number: Int
    let title: String
    let novelID: String
    let chapterID: String?
    let citation: ConversationCitation
    var id: Int { number }
}

struct CitationSelection: Identifiable {
    let id = UUID()
    let sources: [CitationSource]
}

struct CitationActions {
    var sources: [CitationSource] = []
    var open: ([CitationSource]) -> Void = { _ in }
    var quote: ((CitationSource) -> Void)?

    func resolve(_ numbers: [Int]) -> [CitationSource] {
        numbers.compactMap { number in sources.first { $0.number == number } }
    }
}

extension EnvironmentValues {
    @Entry var citationActions = CitationActions()
}

private final class CitationAttachment: NSTextAttachment {
    var numbers: [Int] = []
}

/// Only paragraphs with receipts use TextKit. An attachment never splits across two lines.
struct CitationText: UIViewRepresentable {
    let value: AttributedString
    let groups: [CitationGroup]
    let streaming: Bool
    let style: UIFont.TextStyle
    let spacing: CGFloat
    let secondary: Bool
    let bold: Bool
    @Environment(\.citationActions) private var actions
    @Environment(\.openURL) private var openURL
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.colorScheme) private var scheme

    struct LayoutKey: Equatable {
        let value: AttributedString
        let groups: [CitationGroup]
        let streaming: Bool
        let style: UIFont.TextStyle
        let spacing: CGFloat
        let secondary: Bool
        let bold: Bool
        let typeSize: DynamicTypeSize
        let scheme: ColorScheme
    }

    @MainActor final class Coordinator: NSObject, UITextViewDelegate {
        var rendered: LayoutKey?
        var actions = CitationActions()
        var follow: (URL) -> Void = { _ in }

        private func sources(_ view: UITextView, _ item: UITextItem) -> [CitationSource] {
            let index = item.range.location
            guard index < view.textStorage.length,
                  let attachment = view.textStorage.attribute(.attachment, at: index, effectiveRange: nil) as? CitationAttachment else { return [] }
            return actions.resolve(attachment.numbers)
        }

        func textView(_ view: UITextView, primaryActionFor item: UITextItem, defaultAction: UIAction) -> UIAction? {
            let items = sources(view, item)
            if !items.isEmpty {
                return UIAction { [weak self] _ in
                    UISelectionFeedbackGenerator().selectionChanged()
                    self?.actions.open(items)
                }
            }
            if case .link(let url) = item.content {
                return UIAction { [weak self] _ in self?.follow(url) }
            }
            return defaultAction
        }

        func textView(_ view: UITextView, menuConfigurationFor item: UITextItem, defaultMenu: UIMenu) -> UITextItem.MenuConfiguration? {
            let items = sources(view, item)
            guard !items.isEmpty else { return .init(menu: defaultMenu) }
            let menus = items.map { source in
                var entries = [UIAction(title: "查看原文") { [weak self] _ in self?.actions.open([source]) }]
                if !source.citation.excerpt.isEmpty {
                    entries.append(UIAction(title: "复制原文") { _ in UIPasteboard.general.string = source.citation.excerpt })
                    if actions.quote != nil {
                        entries.append(UIAction(title: "引用到输入框") { [weak self] _ in self?.actions.quote?(source) })
                    }
                }
                return UIMenu(title: "\(source.number) · \(source.title)", options: items.count == 1 ? .displayInline : [], children: entries)
            }
            return .init(preview: nil, menu: UIMenu(children: menus))
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> UITextView {
        let view = UITextView(usingTextLayoutManager: true)
        view.backgroundColor = .clear
        view.isEditable = false
        view.isScrollEnabled = false
        view.textContainerInset = .zero
        view.textContainer.lineFragmentPadding = 0
        view.delegate = context.coordinator
        view.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        return view
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UITextView, context: Context) -> CGSize? {
        guard let width = proposal.width, width.isFinite, width > 0 else { return nil }
        return uiView.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
    }

    func updateUIView(_ view: UITextView, context: Context) {
        context.coordinator.actions = actions
        context.coordinator.follow = { openURL($0) }
        // Draft changes refresh the menu actions but must not reset an active text selection.
        let key = LayoutKey(value: value, groups: groups, streaming: streaming, style: style, spacing: spacing,
                            secondary: secondary, bold: bold, typeSize: typeSize, scheme: scheme)
        guard context.coordinator.rendered != key else { return }
        context.coordinator.rendered = key
        let traits = view.traitCollection
        let base = UIFont.preferredFont(forTextStyle: style, compatibleWith: traits)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = spacing
        let text = NSMutableAttributedString()
        for run in value.runs {
            let intent = run.inlinePresentationIntent ?? []
            var font = intent.contains(.code) ? UIFont.monospacedSystemFont(ofSize: base.pointSize, weight: .regular) : base
            var symbolic = font.fontDescriptor.symbolicTraits
            if bold || intent.contains(.stronglyEmphasized) { symbolic.insert(.traitBold) }
            if intent.contains(.emphasized) { symbolic.insert(.traitItalic) }
            if let descriptor = font.fontDescriptor.withSymbolicTraits(symbolic) {
                font = UIFont(descriptor: descriptor, size: base.pointSize)
            }
            var attributes: [NSAttributedString.Key: Any] = [
                .font: font, .paragraphStyle: paragraph,
                .foregroundColor: UIColor(run.swiftUI.foregroundColor ?? (secondary ? AppTheme.textSecondary : ReadingSpace.ink))
            ]
            if let link = run.link { attributes[.link] = link }
            if intent.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            text.append(NSAttributedString(string: String(value[run.range].characters), attributes: attributes))
        }
        let small = UIFont.preferredFont(forTextStyle: .caption1, compatibleWith: traits)
        let font = UIFont.systemFont(ofSize: small.pointSize, weight: .medium)
        for group in groups.reversed() {
            let label = NSAttributedString(string: group.label, attributes: [.font: font, .foregroundColor: UIColor(AppTheme.primary)])
            let size = CGSize(width: ceil(label.size().width) + 16, height: ceil(font.lineHeight) + 3)
            let attachment = CitationAttachment()
            attachment.numbers = group.numbers
            attachment.bounds = CGRect(x: 0, y: round((base.capHeight - size.height) / 2), width: size.width, height: size.height)
            attachment.image = Self.bubble(label, size: size, scheme: scheme)
            attachment.accessibilityLabel = "引用 " + group.numbers.map(String.init).joined(separator: "、")
            let note = NSMutableAttributedString(attributedString: NSAttributedString(attachment: attachment))
            note.addAttributes([.paragraphStyle: paragraph, .font: base], range: NSRange(location: 0, length: 1))
            if !streaming, let url = URL(string: "catslibrary-citation://source/" + group.numbers.map(String.init).joined(separator: ",")) {
                note.addAttribute(.link, value: url, range: NSRange(location: 0, length: 1))
            }
            text.replaceCharacters(in: group.range, with: note)
        }
        view.linkTextAttributes = [.foregroundColor: UIColor(AppTheme.primary)]
        view.isSelectable = !streaming
        view.attributedText = text
    }

    private static func bubble(_ label: NSAttributedString, size: CGSize, scheme: ColorScheme) -> UIImage {
        UIGraphicsImageRenderer(size: size).image { _ in
            UIColor(AppTheme.surfaceSecondary).resolvedColor(with: UITraitCollection(userInterfaceStyle: scheme == .dark ? .dark : .light)).setFill()
            UIBezierPath(roundedRect: CGRect(origin: .zero, size: size).insetBy(dx: 2, dy: 0), cornerRadius: size.height / 2).fill()
            label.draw(at: CGPoint(x: 8, y: (size.height - label.size().height) / 2))
        }
    }
}

struct CitationSheet: View {
    let selection: CitationSelection
    let token: String
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.dismiss) private var dismiss
    @State private var index = 0

    var body: some View {
        let sources = selection.sources
        TabView(selection: $index) {
            ForEach(sources.indices, id: \.self) { position in
                let source = sources[position]
                NavigationStack {
                    Group {
                        if let chapter = source.chapterID, !chapter.isEmpty {
                            ConversationChapterPreview(novelID: source.novelID, chapterID: chapter, token: token,
                                                       citation: source.citation, sourceTitle: source.title,
                                                       close: { dismiss() })
                        } else {
                            ScrollView {
                                Text(verbatim: source.citation.excerpt).lineSpacing(6).textSelection(.enabled).padding()
                            }
                            .navigationTitle(source.title).navigationBarTitleDisplayMode(.inline)
                            .toolbar { ToolbarItem(placement: .confirmationAction) { Button("完成") { dismiss() } } }
                        }
                    }
                    .safeAreaBar(edge: .top, spacing: 0) {
                        if sources.count > 1 { pagingBar(count: sources.count) }
                    }
                    .scrollEdgeEffectStyle(.soft, for: .top)
                }.tag(position)
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
        .background(ReadingSpace.profilePaper)
        .presentationDetents(typeSize.isAccessibilitySize ? [.large] : [.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func pagingBar(count: Int) -> some View {
        HStack {
            Button("上一条") { withAnimation { index = max(0, index - 1) } }.disabled(index == 0)
            Spacer()
            Text("\(index + 1) / \(count)").monospacedDigit().foregroundStyle(ReadingSpace.profileMuted)
            Spacer()
            Button("下一条") { withAnimation { index = min(count - 1, index + 1) } }.disabled(index == count - 1)
        }
        .font(.subheadline).padding(.horizontal, 20).frame(minHeight: 44)
    }
}

struct CitationReader: View {
    private struct Detail: Decodable { let novel: Novel }
    let chapter: ChapterFull
    let citation: ConversationCitation
    let token: String
    @Environment(\.dismiss) private var dismiss
    @State private var novel: Novel?
    @State private var error: String?
    @State private var retry = 0

    var body: some View {
        NavigationStack {
            Group {
                if let novel {
                    ReaderView(novel: novel, chapterOrder: chapter.order, searchQuery: citation.searchLine,
                               initialChapterID: chapter.id, initialCitation: citation)
                } else if let error {
                    VStack {
                        Text(verbatim: error)
                        Button("重试") { retry += 1 }
                    }
                } else {
                    ProgressView("正在打开阅读器…")
                }
            }
            .toolbar { ToolbarItem(placement: .topBarLeading) { Button("返回引用") { dismiss() } } }
            .task(id: retry) {
                error = nil
                do {
                    guard token == APIClient.shared.token else { dismiss(); return }
                    let detail: Detail = try await APIClient.shared.getReader("/api/novels/" + ReaderMediaAPI.pathSegment(chapter.novelId), auth: true)
                    guard !Task.isCancelled, token == APIClient.shared.token, detail.novel.id == chapter.novelId else { dismiss(); return }
                    novel = detail.novel
                } catch {
                    if !Task.isCancelled { self.error = AppCopy.friendlyError(error) }
                }
            }
        }
    }
}
