import SwiftUI
import UIKit

/// 可选中的正文文本：保留 iOS 原生选区手柄、复制菜单和选择反馈，
/// 并在选区菜单的第一项提供“写段评”。
struct SelectableTextView: UIViewRepresentable {
    let attributedText: NSAttributedString
    let textColor: UIColor
    let isThoughtActionEnabled: Bool
    var selectionActionTitle = "写段评"
    var accessibilityID: String? = nil
    var thoughtCount: Int = 0
    var thoughtMarkerColor: UIColor = .secondaryLabel
    var onThoughtMarkerTap: (() -> Void)? = nil
    var onBodyTap: ((CGPoint) -> Void)? = nil
    var onSelectionChange: ((Bool) -> Void)? = nil
    var onInspiration: ((String, NSRange) -> Void)? = nil
    var onEcho: ((String, NSRange) -> Void)? = nil
    var onCharacterCard: ((String, NSRange) -> Void)? = nil
    let onThought: (String, NSRange) -> Void

    func makeUIView(context: Context) -> ThoughtSelectableTextView {
        let view = ThoughtSelectableTextView()
        configure(view)
        return view
    }

    func updateUIView(_ uiView: ThoughtSelectableTextView, context: Context) {
        configure(uiView)
    }

    @available(iOS 16.0, *)
    func sizeThatFits(
        _ proposal: ProposedViewSize,
        uiView: ThoughtSelectableTextView,
        context: Context
    ) -> CGSize? {
        guard let width = proposal.width, width > 0 else { return nil }
        let fitting = uiView.sizeThatFits(
            CGSize(width: width, height: CGFloat.greatestFiniteMagnitude)
        )
        return CGSize(width: width, height: ceil(fitting.height))
    }

    private func configure(_ view: ThoughtSelectableTextView) {
        view.selectionActionTitle = selectionActionTitle
        view.isThoughtActionEnabled = isThoughtActionEnabled
        view.accessibilityIdentifier = accessibilityID
        if view.textColor?.isEqual(textColor) != true {
            view.textColor = textColor
        }
        view.onInspiration = onInspiration
        view.onEcho = onEcho
        view.onCharacterCard = onCharacterCard
        view.onThought = onThought
        view.onThoughtMarkerTap = onThoughtMarkerTap
        view.onBodyTap = onBodyTap
        view.onSelectionChange = onSelectionChange
        let sameAttributedText = view.configuredAttributedText === attributedText
            || view.configuredAttributedText?.isEqual(to: attributedText) == true
        let needsTextUpdate = !sameAttributedText
            || view.configuredTextColor?.isEqual(textColor) != true
            || view.configuredThoughtCount != thoughtCount
            || view.thoughtMarkerButton.tintColor.isEqual(thoughtMarkerColor) != true
        if needsTextUpdate {
            view.isApplyingTextUpdate = true
            defer { view.isApplyingTextUpdate = false }
            let renderedText = NSMutableAttributedString(attributedString: attributedText)
            if renderedText.length > 0 {
                renderedText.addAttribute(
                    .foregroundColor,
                    value: textColor,
                    range: NSRange(location: 0, length: renderedText.length)
                )
            }
            view.setBodyText(renderedText, thoughtCount: thoughtCount, markerColor: thoughtMarkerColor)
            view.configuredAttributedText = attributedText
            view.configuredTextColor = textColor
            // 字体或容器宽度变化会让 UITextView 暂时保留旧的横向偏移；正文不可横向滚动，
            // 每次真正重排后都把它归零，避免切换字号时文字整体向左漂移。
            view.setContentOffset(.zero, animated: false)
            view.invalidateIntrinsicContentSize()
        }
    }
}

final class ThoughtSelectableTextView: UITextView, UITextViewDelegate {
    var isThoughtActionEnabled = true
    var onInspiration: ((String, NSRange) -> Void)?
    var selectionActionTitle = "写段评"
    var onEcho: ((String, NSRange) -> Void)?
    var onCharacterCard: ((String, NSRange) -> Void)?
    var onThought: ((String, NSRange) -> Void)?
    var onSelectionChange: ((Bool) -> Void)?
    var onThoughtMarkerTap: (() -> Void)?
    var onBodyTap: ((CGPoint) -> Void)? {
        didSet { bodyTapRecognizer.isEnabled = onBodyTap != nil }
    }
    private let bodyTapDelegate = ReaderBodyTapDelegate()
    private lazy var bodyTapRecognizer = UITapGestureRecognizer(target: self, action: #selector(tapBody(_:)))
    private(set) var configuredThoughtCount = 0
    let thoughtMarkerButton = UIButton(type: .system)
    private(set) var thoughtMarkerRange: NSRange?
    private var sourceTextLength: Int?
    // A nil attachment image draws UIKit's document placeholder behind the
    // button. Reserve inline space with a transparent image instead.
    private static let markerPlaceholderImage: UIImage = {
        let format = UIGraphicsImageRendererFormat()
        format.opaque = false
        return UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1), format: format).image { _ in }
    }()
    var isApplyingTextUpdate = false
    /// The incoming attributed text is intentionally tracked separately from
    /// `attributedText`: the rendered UIKit value also contains the bridge's
    /// foreground-color attribute, so comparing the two directly would make
    /// every SwiftUI update look like a text change.
    var configuredAttributedText: NSAttributedString?
    var configuredTextColor: UIColor?
    // NSTextContainer.layoutManager and NSLayoutManager.textStorage are unowned(unsafe).
    // Keep the root alive before UIKit receives the container, including optimized builds.
    private let retainedTextStorage: NSTextStorage?

    override init(frame: CGRect, textContainer: NSTextContainer?) {
        // Use the same TextKit 1 geometry as pagination, with a custom quote underline renderer.
        let container = textContainer ?? NSTextContainer(size: CGSize(width: 0, height: CGFloat.greatestFiniteMagnitude))
        container.widthTracksTextView = true
        if textContainer == nil {
            let storage = NSTextStorage()
            let manager = ThoughtWaveLayoutManager()
            storage.addLayoutManager(manager)
            manager.addTextContainer(container)
            retainedTextStorage = storage
        } else {
            retainedTextStorage = nil
        }
        super.init(frame: frame, textContainer: container)
        configureInteraction()
    }

    required init?(coder: NSCoder) {
        retainedTextStorage = nil
        super.init(coder: coder)
        configureInteraction()
    }

    private func configureInteraction() {
        delegate = self
        isEditable = false
        isSelectable = true
        isScrollEnabled = false
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        allowsEditingTextAttributes = false
        backgroundColor = .clear
        textContainerInset = .zero
        textContainer.lineFragmentPadding = 0
        setContentCompressionResistancePriority(.required, for: .vertical)
        thoughtMarkerButton.isHidden = true
        thoughtMarkerButton.addTarget(self, action: #selector(openThoughtMarker), for: .touchUpInside)
        addSubview(thoughtMarkerButton)
        bodyTapDelegate.marker = thoughtMarkerButton
        bodyTapRecognizer.delegate = bodyTapDelegate
        bodyTapRecognizer.cancelsTouchesInView = false
        bodyTapRecognizer.isEnabled = false
        addGestureRecognizer(bodyTapRecognizer)
    }

    /// Reserve the marker's width in TextKit, so it follows the last character
    /// and wraps as a unit. The control itself remains a native 44pt button.
    func setBodyText(_ body: NSAttributedString, thoughtCount: Int, markerColor: UIColor) {
        sourceTextLength = body.length
        configuredThoughtCount = thoughtCount
        thoughtMarkerRange = nil
        thoughtMarkerButton.isHidden = thoughtCount <= 0
        thoughtMarkerButton.tintColor = markerColor
        textContainerInset = .zero
        let rendered = NSMutableAttributedString(attributedString: body)
        if thoughtCount > 0, body.length > 0 {
            let font = body.attribute(.font, at: body.length - 1, effectiveRange: nil) as? UIFont
                ?? UIFont.preferredFont(forTextStyle: .body)
            var configuration = UIButton.Configuration.plain()
            configuration.image = UIImage(systemName: "text.bubble")
            configuration.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(textStyle: .caption1)
            configuration.title = "\(thoughtCount)"
            configuration.imagePadding = 2
            configuration.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 3, bottom: 0, trailing: 1)
            configuration.baseForegroundColor = markerColor
            configuration.background = .clear()
            configuration.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
                var attributes = attributes
                attributes.font = UIFont.systemFont(
                    ofSize: UIFont.preferredFont(forTextStyle: .caption1).pointSize,
                    weight: .regular
                )
                return attributes
            }
            thoughtMarkerButton.configuration = configuration
            thoughtMarkerButton.configurationUpdateHandler = { button in
                guard var updated = button.configuration else { return }
                updated.baseForegroundColor = button.isHighlighted ? UIColor(AppTheme.primary) : markerColor
                updated.background = .clear()
                button.configuration = updated
            }
            thoughtMarkerButton.accessibilityLabel = "\(thoughtCount) 条段评"
            thoughtMarkerButton.accessibilityHint = "查看此段落的想法"
            let markerWidth = max(44, thoughtMarkerButton.intrinsicContentSize.width)
            let attachment = NSTextAttachment()
            attachment.image = Self.markerPlaceholderImage
            attachment.bounds = CGRect(x: 0, y: font.descender, width: markerWidth, height: font.lineHeight)
            var attributes: [NSAttributedString.Key: Any] = [.font: font]
            if let style = body.attribute(.paragraphStyle, at: body.length - 1, effectiveRange: nil) {
                attributes[.paragraphStyle] = style
            }
            // Keep the last word and the attachment together without paying for a
            // body-sized space. The button already supplies its own leading gap.
            // A full-width Chinese stop also has empty space on its right.
            if body.string.hasSuffix("。") {
                rendered.addAttribute(.kern, value: -min(6, font.pointSize * 0.25),
                                      range: NSRange(location: body.length - 1, length: 1))
            }
            rendered.append(NSAttributedString(string: "\u{2060}", attributes: attributes))
            thoughtMarkerRange = NSRange(location: rendered.length, length: 1)
            let placeholder = NSMutableAttributedString(attributedString: NSAttributedString(attachment: attachment))
            placeholder.addAttributes(attributes, range: NSRange(location: 0, length: 1))
            rendered.append(placeholder)
            textContainerInset.bottom = max(0, (44 - font.lineHeight) / 2)
        } else {
            thoughtMarkerButton.isHidden = true
        }
        attributedText = rendered
        invalidateIntrinsicContentSize()
        setNeedsLayout()
    }

    override func sizeThatFits(_ size: CGSize) -> CGSize {
        let fitting = super.sizeThatFits(size)
        return CGSize(width: fitting.width, height: max(fitting.height, thoughtMarkerRange == nil ? 0 : 44))
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        guard let thoughtMarkerRange else { return }
        layoutManager.ensureLayout(for: textContainer)
        let glyphs = layoutManager.glyphRange(forCharacterRange: thoughtMarkerRange, actualCharacterRange: nil)
        let rect = layoutManager.boundingRect(forGlyphRange: glyphs, in: textContainer)
        thoughtMarkerButton.frame = CGRect(
            x: rect.minX + textContainerInset.left,
            y: max(0, rect.midY + textContainerInset.top - 22),
            width: rect.width,
            height: 44
        )
    }

    @objc private func openThoughtMarker() {
        onThoughtMarkerTap?()
    }

    @objc private func tapBody(_ recognizer: UITapGestureRecognizer) {
        guard !hasSelection else { return }
        onBodyTap?(recognizer.location(in: self))
    }

    private var selectedBodyRange: NSRange {
        bodyRange(in: selectedRange)
    }

    private func bodyRange(in selection: NSRange) -> NSRange {
        let length = sourceTextLength ?? textStorage.length
        guard selection.location != NSNotFound, selection.location < length else {
            return NSRange(location: 0, length: 0)
        }
        return NSRange(location: selection.location, length: min(selection.length, length - selection.location))
    }

    private var hasSelection: Bool {
        selectedBodyRange.length > 0
    }

    func textViewDidChangeSelection(_ textView: UITextView) {
        guard !isApplyingTextUpdate else { return }
        onSelectionChange?(hasSelection)
    }

    private var selectedTextValue: String? {
        guard hasSelection else { return nil }
        return (textStorage.string as NSString).substring(with: selectedBodyRange)
    }

    override func copy(_ sender: Any?) {
        guard thoughtMarkerRange != nil else { super.copy(sender); return }
        if let selectedTextValue { UIPasteboard.general.string = selectedTextValue }
    }

    func textView(
        _ textView: UITextView,
        editMenuForTextInRanges ranges: [NSValue],
        suggestedActions: [UIMenuElement]
    ) -> UIMenu? {
        guard isThoughtActionEnabled || onInspiration != nil, ranges.count == 1,
              let selection = ranges.first?.rangeValue, bodyRange(in: selection).length > 0
        else { return nil }

        let writeThought = UIAction(title: selectionActionTitle) { [weak self] _ in
            self?.addThought(from: selection)
        }
        var actions: [UIMenuElement] = isThoughtActionEnabled ? [writeThought] : []
        if onInspiration != nil {
            actions.append(UIAction(title: "收藏灵感", image: UIImage(systemName: "bookmark")) { [weak self] _ in
                guard let self else { return }
                let range = self.bodyRange(in: selection)
                guard range.length > 0 else { return }
                self.onInspiration?((self.textStorage.string as NSString).substring(with: range), range)
            })
        }
        if onCharacterCard != nil {
            actions.append(UIAction(title: "这个人，我见过吗？", image: UIImage(systemName: "person.text.rectangle")) { [weak self] _ in
                guard let self else { return }
                let range = self.bodyRange(in: selection)
                guard range.length > 0 else { return }
                self.onCharacterCard?((self.textStorage.string as NSString).substring(with: range), range)
            })
        }
        if onEcho != nil {
            actions.append(UIAction(title: "故事里的回声", image: UIImage(systemName: "quote.opening")) { [weak self] _ in
                guard let self else { return }
                let range = self.bodyRange(in: selection)
                guard range.length > 0 else { return }
                self.onEcho?((self.textStorage.string as NSString).substring(with: range), range)
            })
        }
        return UIMenu(children: actions + suggestedActions)
    }

    func addThought(from selection: NSRange) {
        let range = bodyRange(in: selection)
        guard isThoughtActionEnabled, range.length > 0 else { return }
        let quote = (textStorage.string as NSString).substring(with: range)
        onThought?(quote, range)
    }
}

/// The inline marker must never also trigger a reader edge tap or toolbar toggle.
private final class ReaderBodyTapDelegate: NSObject, UIGestureRecognizerDelegate {
    weak var marker: UIButton?

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard let marker, let touchedView = touch.view else { return true }
        return !touchedView.isDescendant(of: marker)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                           shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }
}
