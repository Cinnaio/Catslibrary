import SwiftUI
import UIKit

/// 在 App 根窗口监听外部点击，统一收起当前输入控件的键盘。
/// 文本输入控件自身的点击会被忽略，保证切换输入位置时键盘不会闪退。
struct GlobalKeyboardDismissal: UIViewRepresentable {
    func makeUIView(context: Context) -> KeyboardDismissalHostView {
        KeyboardDismissalHostView()
    }

    func updateUIView(_ uiView: KeyboardDismissalHostView, context: Context) {}
}

/// Native SwiftUI buttons can share one hosting view with the background.
/// Mark only the composer bounds, leaving taps elsewhere in this window alone.
struct KeyboardFocusRegion: UIViewRepresentable {
    @MainActor static let regions = NSHashTable<UIView>.weakObjects()

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        Self.regions.add(view)
        return view
    }

    func updateUIView(_ uiView: UIView, context: Context) {}

    static func dismantleUIView(_ uiView: UIView, coordinator: ()) {
        regions.remove(uiView)
    }
}

final class KeyboardDismissalHostView: UIView, UIGestureRecognizerDelegate {
    private weak var attachedWindow: UIWindow?
    private weak var editingView: UIView?
    private weak var touchedEditor: UIView?
    private lazy var tapGesture: UITapGestureRecognizer = {
        let gesture = UITapGestureRecognizer(target: self, action: #selector(handleTap(_:)))
        gesture.cancelsTouchesInView = false
        gesture.delaysTouchesEnded = false
        gesture.delegate = self
        return gesture
    }()

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
    }

    required init?(coder: NSCoder) {
        super.init(coder: coder)
        isUserInteractionEnabled = false
        isAccessibilityElement = false
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        guard attachedWindow !== window else { return }
        attachedWindow?.removeGestureRecognizer(tapGesture)
        editingView = nil
        NotificationCenter.default.removeObserver(self)
        attachedWindow = window
        if window != nil {
            for name in [UITextField.textDidBeginEditingNotification, UITextView.textDidBeginEditingNotification] {
                NotificationCenter.default.addObserver(self, selector: #selector(beganEditing(_:)), name: name, object: nil)
            }
        }
        window?.addGestureRecognizer(tapGesture)
    }

    deinit {
        attachedWindow?.removeGestureRecognizer(tapGesture)
    }

    @objc private func beganEditing(_ note: Notification) {
        guard let editor = note.object as? UIView, editor.window === attachedWindow else { return }
        editingView = editor
    }

    @objc private func handleTap(_ gesture: UITapGestureRecognizer) {
        defer { touchedEditor = nil }
        guard gesture.state == .ended, let editor = touchedEditor, editor === editingView,
              editor.window === attachedWindow, editor.isFirstResponder,
              (editor as? UITextInput)?.markedTextRange == nil else { return }
        editor.resignFirstResponder()
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        guard let editor = editingView, editor.isFirstResponder, editor.window === attachedWindow else { return false }
        for region in KeyboardFocusRegion.regions.allObjects where region.window === attachedWindow {
            if region.bounds.contains(touch.location(in: region)) { return false }
        }
        var view = touch.view
        while let current = view {
            if current is UIControl || current is UITextInput {
                return false
            }
            view = current.superview
        }
        touchedEditor = editor
        return true
    }
}
