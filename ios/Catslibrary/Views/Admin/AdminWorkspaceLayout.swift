import SwiftUI

/// 后台工作台共用连续纸面；保留原生列表的复用、刷新与操作。
struct AdminWorkspaceList<Content: View>: View {
    private let maximumWidth: CGFloat
    private let content: Content

    init(maximumWidth: CGFloat = 820, @ViewBuilder content: () -> Content) {
        self.maximumWidth = maximumWidth
        self.content = content()
    }

    var body: some View {
        List {
            content
                .tint(AppTheme.primary)
                .listRowBackground(Color.clear)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 8, leading: 24, bottom: 8, trailing: 24))
        }
        .modifier(ReadingSpaceRoomListStyle())
        .contentMargins(.bottom, 32, for: .scrollContent)
        .frame(maxWidth: maximumWidth)
        .frame(maxWidth: .infinity)
        .background(ReadingSpace.profilePaper)
        .foregroundStyle(ReadingSpace.ink)
        .readingSpaceNavigation()
        .scrollDismissesKeyboard(.interactively)
    }
}

struct AdminWorkspaceHeading: View {
    let title: String
    var detail: String = ""

    init(_ title: String, detail: String = "") {
        self.title = title
        self.detail = detail
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(title)
                .font(serifFont(.title, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .accessibilityAddTraits(.isHeader)
            if !detail.isEmpty {
                Text(detail)
                    .font(.footnote)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .lineSpacing(3)
            }
        }
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.top, 12)
        .padding(.bottom, 8)
    }
}

/// 分区标题是普通内容行，随正文滚动，不产生吸顶背景。
struct AdminWorkspaceSection<Content: View>: View {
    let title: String
    private let content: Content

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        Group {
            Text(title)
                .font(serifFont(.title3, .medium))
                .foregroundStyle(ReadingSpace.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, 16)
                .padding(.bottom, 2)
                .accessibilityAddTraits(.isHeader)
            content
        }
    }
}

/// 无需跨字段管理焦点的后台表单共用此输入样式。
struct AdminWorkspaceInput<Content: View>: View {
    let title: String
    private let content: Content
    @FocusState private var focused: Bool

    init(_ title: String, @ViewBuilder content: () -> Content) {
        self.title = title
        self.content = content()
    }

    var body: some View {
        AccountSettingsField(title, isFocused: focused) {
            content.focused($focused)
        }
    }
}

struct AdminWorkspaceResultsNotice: View {
    let failed: Bool

    var body: some View {
        Label(failed ? "新条件加载失败，以下仍是上次的结果" : "正在读取新条件，以下仍是上次的结果",
              systemImage: failed ? "exclamationmark.circle" : "arrow.triangle.2.circlepath")
            .font(.footnote)
            .foregroundStyle(failed ? AppTheme.warning : ReadingSpace.profileMuted)
            .fixedSize(horizontal: false, vertical: true)
    }
}

struct AdminWorkspaceEntry: View {
    let title: String
    let systemImage: String
    var detail: String = ""
    let isWorking: Bool

    init(_ title: String, systemImage: String, detail: String = "", isWorking: Bool = false) {
        self.title = title
        self.systemImage = systemImage
        self.detail = detail
        self.isWorking = isWorking
    }

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: AppLayout.rowIconSpacing) {
            AppRowIcon(systemImage, isWorking: isWorking)
                .foregroundStyle(ReadingSpace.profileMuted)
            VStack(alignment: .leading, spacing: 4) {
                Text(title)
                    .font(.body.weight(.medium))
                    .foregroundStyle(ReadingSpace.ink)
                if !detail.isEmpty {
                    Text(detail)
                        .font(.footnote)
                        .foregroundStyle(ReadingSpace.profileMuted)
                        .lineSpacing(2)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .font(.body)
        .padding(.vertical, 4)
        .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
        .contentShape(Rectangle())
    }
}

/// 纯文字目录由原生 NavigationLink 提供箭头与按下反馈。
struct WorkspaceDirectoryEntry: View {
    let title: String
    var detail = ""
    var bookTitle = false
    var action = false
    var isWorking = false

    var body: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 5) {
                Text(title)
                    .font(bookTitle ? serifFont(.body, .medium) : .body)
                    .foregroundStyle(action ? AppTheme.primary : ReadingSpace.ink)
                if !detail.isEmpty {
                    Text(detail)
                        .font(.footnote)
                        .foregroundStyle(ReadingSpace.profileMuted)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            if isWorking { AdminInlineProgress().accessibilityHidden(true) }
        }
        .workspaceDirectoryRow()
    }
}

extension View {
    func workspaceDirectoryRow() -> some View {
        padding(.vertical, 7)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
            .contentShape(Rectangle())
            .overlay(alignment: .bottom) {
                Rectangle()
                    .fill(ReadingSpace.profileMuted.opacity(0.14))
                    .frame(height: 0.5)
                    .accessibilityHidden(true)
            }
            .accessibilityElement(children: .combine)
    }
}
