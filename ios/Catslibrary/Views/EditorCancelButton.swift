import SwiftUI

/// Keep the confirmation anchored to the toolbar button on iPad.
struct EditorCancelButton: View {
    let changed: Bool
    let busy: Bool
    let discard: () -> Void
    @State private var confirming = false

    var body: some View {
        Button("取消") {
            if changed { confirming = true } else { discard() }
        }
        .disabled(busy)
        .confirmationDialog("放弃未保存的修改？", isPresented: $confirming, titleVisibility: .visible) {
            Button("放弃修改", role: .destructive) { if !busy { discard() } }
            Button("继续编辑", role: .cancel) {}
        }
    }
}
