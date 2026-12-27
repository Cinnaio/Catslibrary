import SwiftUI

struct LoadErrorNotice: View {
    let message: String
    let isLoading: Bool
    let retry: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Label(message, systemImage: "wifi.exclamationmark")
                .font(.footnote)
                .foregroundStyle(AppTheme.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
            Button(action: retry) {
                Label {
                    Text(isLoading ? "正在重试…" : "重试")
                } icon: {
                    if isLoading { AppActivityIndicator(tint: AppTheme.primary) }
                    else { Image(systemName: "arrow.clockwise") }
                }
                .font(.subheadline.weight(.semibold))
                .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                .contentShape(Rectangle())
            }
            .tint(AppTheme.primary)
            .disabled(isLoading)
        }
        .padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("load.error")
    }
}
