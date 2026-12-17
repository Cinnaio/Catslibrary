import Foundation
import Observation
import SwiftUI
import UIKit
import CatslibraryCore

/// 阅读设置：本地立即生效 + 与服务器 LWW 合并同步。
/// 键值表与 api/src/services/reader-settings.ts 完全一致。
@Observable
@MainActor
final class ReaderSettingsStore {
    static let shared = ReaderSettingsStore()
    private static let defaultValues = ReaderSettingsState.defaultValues
    /// 原生客户端使用独立分区；后端首次迁移时继承旧 mobile 快照。
    private static let syncDevice: ReaderDevice = .ios

    private struct Session: Equatable {
        let userID: String
        let generation: UUID
    }

    private let localStore: ReaderLocalStore
    private(set) var activeUserID: String?
    private var sessionGeneration = UUID()
    var values: [String: String] = [:]
    var updatedAt: [String: Int64] = [:]
    private var dirtyKeys: Set<String> = []
    private(set) var lastSyncError: String?

    private var syncTask: Task<Void, Never>?
    private let knownKeys = ReaderSettingsState.knownKeys

    init(localStore: ReaderLocalStore = ReaderLocalStore()) {
        self.localStore = localStore
        values = Self.defaultValues
    }

    /// 切换当前账号时加载该账号自己的阅读设置；不再复用上一个账号的内存状态。
    func activate(userID: String) {
        let trimmed = userID.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            deactivate()
            return
        }
        guard activeUserID != trimmed else { return }

        syncTask?.cancel()
        persistCurrent()
        sessionGeneration = UUID()
        activeUserID = trimmed

        let snapshot = localStore.loadSettings(userID: trimmed)
            ?? ReaderSettingsSnapshot(values: Self.defaultValues, updatedAt: [:])
        apply(snapshot)
        lastSyncError = nil
    }

    /// 退出登录或会话失效时只保留该账号的本地快照，清空当前内存中的用户数据。
    func deactivate() {
        syncTask?.cancel()
        persistCurrent()
        sessionGeneration = UUID()
        activeUserID = nil
        apply(ReaderSettingsSnapshot(values: Self.defaultValues, updatedAt: [:]))
        lastSyncError = nil
    }

    var hasPendingSync: Bool { !dirtyKeys.isEmpty }

    var autoScrollSpeed: ReaderAutoScrollSpeed {
        ReaderAutoScrollSpeed(rawValue: values["readerAutoScrollSpeed"] ?? "off") ?? .off
    }

    // MARK: - 读取（带默认值）

    /// 字号档位（pt），与 Web 端 FONT_LABELS 对齐；下标 2 为默认 20pt。
    private let fontLevels: [CGFloat] = [15, 18, 20, 23, 27, 32]

    var fontSizeIndex: Int {
        let v = Int(values["fontSize"] ?? "2") ?? 2
        return max(0, min(v, fontLevels.count - 1))
    }

    var bodyFontSizeUnscaled: CGFloat { fontLevels[fontSizeIndex] }
    var fontLevelCount: Int { fontLevels.count }

    /// 服务端协议使用 `page`；兼容早期本地试验值 `paged`，但永远向外暴露协议值。
    var pageMode: String {
        values["readerPageMode"] == "page" || values["readerPageMode"] == "paged" ? "page" : "scroll"
    }
    var bodyFontSize: CGFloat {
        UIFontMetrics(forTextStyle: .body).scaledValue(for: bodyFontSizeUnscaled)
    }

    /// 将 SwiftUI 的 DynamicTypeSize 映射到 UIKit trait，保证 TextKit 分页
    /// 与 SwiftUI 正文展示使用同一套可访问字号。
    private func contentSizeCategory(for size: DynamicTypeSize) -> UIContentSizeCategory {
        switch size {
        case .xSmall: return .extraSmall
        case .small: return .small
        case .medium: return .medium
        case .large: return .large
        case .xLarge: return .extraLarge
        case .xxLarge: return .extraExtraLarge
        case .xxxLarge: return .extraExtraExtraLarge
        case .accessibility1: return .accessibilityMedium
        case .accessibility2: return .accessibilityLarge
        case .accessibility3: return .accessibilityExtraLarge
        case .accessibility4: return .accessibilityExtraExtraLarge
        case .accessibility5: return .accessibilityExtraExtraExtraLarge
        @unknown default: return .large
        }
    }

    private func readerTraits(for size: DynamicTypeSize) -> UITraitCollection {
        UITraitCollection(
            preferredContentSizeCategory: contentSizeCategory(for: size)
        )
    }

    private func scaledReaderFont(
        size: CGFloat,
        weight: UIFont.Weight,
        dynamicTypeSize: DynamicTypeSize
    ) -> UIFont {
        let base = useSerif
            ? SongtiFont.uiFont(size: size, weight: weight)
            : UIFont.systemFont(ofSize: size, weight: weight)
        return UIFontMetrics(forTextStyle: .body).scaledFont(
            for: base,
            compatibleWith: readerTraits(for: dynamicTypeSize)
        )
    }

    func bodyFontSize(for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        scaledReaderFont(
            size: bodyFontSizeUnscaled,
            weight: .regular,
            dynamicTypeSize: dynamicTypeSize
        ).pointSize
    }

    func lineSpacing(for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        let size = bodyFontSize(for: dynamicTypeSize)
        switch lineHeight {
        case ..<1.85:
            return size * 0.95
        case ..<2.05:
            return size * 1.2
        default:
            return size * 1.55
        }
    }

    func paragraphSpacing(for dynamicTypeSize: DynamicTypeSize) -> CGFloat {
        let factor = Double(values["readerParagraphSpacing"] ?? "1.4") ?? 1.4
        return max(4, bodyFontSize(for: dynamicTypeSize) * CGFloat(factor))
    }

    func bodyFont(for dynamicTypeSize: DynamicTypeSize) -> Font {
        Font(scaledReaderFont(
            size: bodyFontSizeUnscaled,
            weight: .regular,
            dynamicTypeSize: dynamicTypeSize
        ))
    }

    func titleFont(for dynamicTypeSize: DynamicTypeSize) -> Font {
        Font(scaledReaderFont(
            size: bodyFontSizeUnscaled + 4,
            weight: .bold,
            dynamicTypeSize: dynamicTypeSize
        ))
    }

    func bodyUIFont(for dynamicTypeSize: DynamicTypeSize) -> UIFont {
        scaledReaderFont(
            size: bodyFontSizeUnscaled,
            weight: .regular,
            dynamicTypeSize: dynamicTypeSize
        )
    }

    func titleUIFont(for dynamicTypeSize: DynamicTypeSize) -> UIFont {
        scaledReaderFont(
            size: bodyFontSizeUnscaled + 4,
            weight: .bold,
            dynamicTypeSize: dynamicTypeSize
        )
    }

    var lineHeight: CGFloat { CGFloat(Double(values["readerLineHeight"] ?? "1.95") ?? 1.95) }
    var themeName: String { values["readerTheme"] ?? "default" }
    var useSerif: Bool { (values["fontFamily"] ?? "serif") == "serif" }
    /// 内容访问权来自会话授权，而非本地阅读偏好。
    var contentMode: String { ContentAccessStore.shared.mode }
    var clickPagingEnabled: Bool {
        let raw = values["readerClickPaging"] ?? "on"
        return raw == "on" || raw == "true" || raw == "1"
    }
    var wakeLockEnabled: Bool {
        let raw = values["readerWakeLock"] ?? "off"
        return raw == "on" || raw == "true" || raw == "1"
    }

    var illustrationsEnabled: Bool { values["readerIllustrations"] != "off" }

    /// 将历史值归一为 Web 端协议值；默认纸面仍跟随系统昼夜。
    var normalizedTheme: String {
        switch themeName {
        case "night", "ink", "black", "dark": return "dark"
        case "default", "system": return "default"
        default: return themeName
        }
    }

    /// 当前纸面是否深色。system/default 跟随系统外观。
    func isDarkPaper(systemDark: Bool) -> Bool {
        switch normalizedTheme {
        case "dark": return true
        case "default": return systemDark
        case "eye", "paper": return false
        default: return false
        }
    }

    /// 阅读器整体配色方案：深色纸面强制 dark，浅色纸面强制 light，
    /// system/default 不强制，直接跟随系统（实现实时昼夜切换）。
    func colorSchemeOverride(systemDark: Bool) -> ColorScheme? {
        switch normalizedTheme {
        case "dark": return .dark
        case "default": return nil
        case "eye", "paper": return .light
        default: return nil
        }
    }

    func backgroundColor(systemDark: Bool) -> Color {
        if isDarkPaper(systemDark: systemDark) {
            return Color(hex: "1C1916")
        }
        switch normalizedTheme {
        case "eye": return Color(hex: "E7EBD9")
        case "paper": return Color(hex: "F2E3C6")
        default: return AppTheme.canvas
        }
    }

    func textColor(systemDark: Bool) -> Color {
        isDarkPaper(systemDark: systemDark)
            ? Color(hex: "EDE4D8")
            : AppTheme.textPrimary
    }

    var bodyFont: Font {
        useSerif
            ? SongtiFont.font(size: bodyFontSize, weight: .regular)
            : .system(size: bodyFontSize)
    }

    var titleFont: Font {
        useSerif
            ? SongtiFont.font(size: bodyFontSize + 4, weight: .bold)
            : .system(size: bodyFontSize + 4, weight: .bold)
    }

    /// 正文 UIFont（与 SwiftUI Font 同源），供 TextKit 分页测量与段落样式使用。
    var bodyUIFont: UIFont {
        useSerif
            ? SongtiFont.uiFont(size: bodyFontSize, weight: .regular)
            : UIFont.systemFont(ofSize: bodyFontSize)
    }

    var titleUIFont: UIFont {
        useSerif
            ? SongtiFont.uiFont(size: bodyFontSize + 4, weight: .bold)
            : UIFont.systemFont(ofSize: bodyFontSize + 4, weight: .bold)
    }

    /// 段间距系数：正文字号 * (系数)。系数来自 readerParagraphSpacing（与 Web 端一致）。
    var paragraphSpacing: CGFloat {
        let factor = Double(values["readerParagraphSpacing"] ?? "1.4") ?? 1.4
        return max(4, bodyFontSize * CGFloat(factor))
    }

    /// 原生阅读页将行距做成更舒展的视觉档位；协议值仍保持与 Web 端一致。
    var lineSpacing: CGFloat {
        switch lineHeight {
        case ..<1.85:
            return bodyFontSize * 0.95
        case ..<2.05:
            return bodyFontSize * 1.2
        default:
            return bodyFontSize * 1.55
        }
    }

    // MARK: - 写入 + 同步

    func set(_ key: String, _ value: String) {
        guard knownKeys.contains(key) else { return }
        var state = ReaderSettingsState(snapshot: currentSnapshot)
        state.set(key, value)
        apply(state.snapshot)
        persistCurrent()
        scheduleSync()
    }

    /// 进入 App 时拉取服务端设置（LWW：服务端时间戳更新则采纳）
    func syncFromServer() async {
        guard let session = currentSession, APIClient.shared.isAuthenticated else { return }
        struct Remote: Codable {
            let settings: [String: String]
            let updatedAt: [String: Int64]
        }
        do {
            let remote: Remote = try await APIClient.shared.get(
                "/api/auth/reader-settings?device=\(Self.syncDevice.rawValue)",
                auth: true
            )
            let result = ReaderSettingsMerge.merge(
                local: currentSnapshot,
                remote: ReaderSettingsSnapshot(values: remote.settings, updatedAt: remote.updatedAt),
                knownKeys: knownKeys
            )
            guard isCurrent(session) else { return }
            apply(result.snapshot)
            persistCurrent()
            lastSyncError = nil
            if result.shouldUpload {
                scheduleSync()
            }
        } catch {
            guard isCurrent(session) else { return }
            lastSyncError = error.localizedDescription
        }
    }

    /// 退出登录前可主动尝试发送一次；失败时 dirtyKeys 会留在本地快照中。
    func flush() async {
        syncTask?.cancel()
        await pushCurrentSnapshot(for: currentSession)
    }

    /// 防抖同步：停止改动 800ms 后推送一次 LWW 负载
    private func scheduleSync() {
        syncTask?.cancel()
        let session = currentSession
        syncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 800_000_000)
            guard !Task.isCancelled, let self else { return }
            await self.pushCurrentSnapshot(for: session)
        }
    }

    private var currentSnapshot: ReaderSettingsSnapshot {
        ReaderSettingsSnapshot(values: values, updatedAt: updatedAt, dirtyKeys: dirtyKeys)
    }

    private func apply(_ snapshot: ReaderSettingsSnapshot) {
        let state = ReaderSettingsState(snapshot: snapshot)
        values = state.values
        updatedAt = state.updatedAt
        dirtyKeys = state.dirtyKeys
    }

    private func persistCurrent() {
        guard let activeUserID else { return }
        localStore.saveSettings(currentSnapshot, userID: activeUserID)
    }

    private func pushCurrentSnapshot(for expectedSession: Session? = nil) async {
        guard let session = currentSession else { return }
        if let expectedSession, expectedSession != session { return }
        guard !OfflineReadingStore.shared.isOfflineSession, APIClient.shared.isAuthenticated, !dirtyKeys.isEmpty else { return }

        let snapshot = currentSnapshot
        do {
            let payload = ReaderSettingsPayload(
                settings: snapshot.values.filter { $0.key != "contentMode" },
                updatedAt: snapshot.updatedAt.filter { $0.key != "contentMode" },
                device: Self.syncDevice
            )
            let body = try APIClient.shared.jsonBody(payload)
            try await APIClient.shared.requestVoid(
                "PUT",
                "/api/auth/reader-settings",
                body: body,
                auth: true
            )
            guard isCurrent(session) else { return }

            var state = ReaderSettingsState(snapshot: currentSnapshot)
            state.markUploaded(snapshot)
            apply(state.snapshot)
            persistCurrent()
            lastSyncError = nil
        } catch {
            guard isCurrent(session) else { return }
            lastSyncError = error.localizedDescription
            persistCurrent()
        }
    }

    private var currentSession: Session? {
        guard let activeUserID else { return nil }
        return Session(userID: activeUserID, generation: sessionGeneration)
    }

    private func isCurrent(_ session: Session) -> Bool {
        activeUserID == session.userID && sessionGeneration == session.generation
    }
}
