import Foundation
import Observation
import CatslibraryCore

/// 应用全局状态：登录会话 + 启动引导。
@Observable
@MainActor
final class AppState {
    static let shared = AppState()

    struct ProfileSummary: Codable {
        let id: String
        let name: String
        let updatedAt: Int64

        init(_ user: User) {
            id = user.id
            name = user.displayName.isEmpty ? user.username : user.displayName
            updatedAt = user.updatedAt
        }
    }

    var readerID: String? { user?.id ?? localAccountID }
    private var savedProfile: ProfileSummary?
    var profileSummary: ProfileSummary? {
        if let user { return ProfileSummary(user) }
        guard let account = localAccountID, savedProfile?.id == account else { return nil }
        return savedProfile
    }

    var user: User? {
        didSet {
            savedProfile = nil
            guard let user, let cache = ReaderSnapshot() else { return }
            let summary = ProfileSummary(user)
            Task {
                guard cache.isCurrent else { return }
                await cache.save(summary, key: "profile-summary")
            }
        }
    }
    var isBooting = true
    private(set) var requiresLogin = false
    private(set) var sessionExpired = false
    private(set) var restoring = false
    private(set) var refreshRevision = UUID()

    var localAccountID: String? {
        let store = OfflineReadingStore.shared
        guard user == nil, store.isOfflineSession, ContentAccessStore.shared.mode == "safe",
              let account = store.activeUserID, account == ReaderProgressStore.shared.activeUserID,
              store.matchesOfflineToken(APIClient.shared.token) else { return nil }
        return account
    }
    /// 启动时恢复会话因网络/服务器问题失败（token 仍在），提示用户稍后重试。
    var sessionRestoreFailed = false
    var pathUnavailable = false
    var readingLocally: Bool { pathUnavailable || sessionRestoreFailed }
    private(set) var isUpdatingAccount = false

    private init() {
        // 任意 401（含运行中 token 过期）集中处理：清 token + 登出
        APIClient.shared.onUnauthorized = { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, !APIClient.shared.isAuthenticated else { return }
                self.sessionExpired = true
                self.requiresLogin = true
                self.user = nil
                self.sessionRestoreFailed = false
                self.isBooting = false
                await self.deactivateLocalAccount(clearOfflineFallback: true)
            }
        }
        #if DEBUG && targetEnvironment(simulator)
        if VisualAudit.enabled {
            // 启动场景使用独立凭证，避免误命中其他模拟账号。
            let token = VisualAudit.scenario.hasPrefix("restore-") || VisualAudit.scenario == "offline-home"
                ? "audit-\(VisualAudit.userID)" : "audit-token"
            APIClient.shared.token = ["login", "guest-home"].contains(VisualAudit.scenario) ? nil : token
            Task {
                if ["login", "guest-home", "restore-error", "restore-success", "restore-expired"].contains(VisualAudit.scenario) {
                    await startSession()
                    return
                } else if VisualAudit.scenario == "offline-home" {
                    OfflineReadingStore.shared.activate(userID: VisualAudit.userID, token: token)
                    await activateOfflineFallbackIfAvailable()
                    await VisualAudit.seedLocalHome()
                    await startSession()
                    return
                } else {
                    await activateAccount(VisualAudit.user)
                }
                isBooting = false
            }
            return
        }
        #endif
        Task { await startSession() }
    }

    /// 只在本机身份匹配时提前进入书房。展示数据不授予任何账号权限。
    private func startSession() async {
        guard APIClient.shared.isAuthenticated else {
            requiresLogin = true
            isBooting = false
            return
        }
        await activateOfflineFallbackIfAvailable()
        if localAccountID != nil { isBooting = false }
        await bootstrap()
        if user == nil && localAccountID == nil { requiresLogin = true }
        isBooting = false
    }

    /// 网络路径不变时服务也可能恢复。仅前台、仍有本机会话且系统可联网时重试。
    func retryWhileActive() async {
        var seconds = 5
        while sessionRestoreFailed && localAccountID != nil && !pathUnavailable {
            do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
            guard !Task.isCancelled, sessionRestoreFailed, !pathUnavailable else { return }
            await bootstrap()
            seconds = min(60, seconds * 2)
        }
    }

    func refreshConnection() async {
        if user == nil {
            await bootstrap()
        } else {
            refreshRevision = UUID()
            syncAccountStateInBackground()
        }
    }

    func bootstrap() async {
        guard !restoring, user == nil, let restoreToken = APIClient.shared.token,
              !restoreToken.isEmpty else { return }
        restoring = true
        defer { restoring = false }
        do {
            let r: MeResponse = try await APIClient.shared.request(
                "GET", "/api/auth/me", auth: true, expectedToken: restoreToken, timeout: 3
            )
            guard APIClient.shared.token == restoreToken, user == nil else { return }
            await activateAccount(r.user)
            guard APIClient.shared.token == restoreToken, user?.id == r.user.id else { return }
            sessionRestoreFailed = false
            syncAccountStateInBackground()
        } catch {
            guard APIClient.shared.token == restoreToken, user == nil else { return }
            if let api = error as? APIError {
                switch api {
                case .unauthorized, .http(401, _), .http(403, _):
                    sessionExpired = true
                    requiresLogin = true
                    sessionRestoreFailed = false
                    APIClient.shared.invalidateSession(expectedToken: restoreToken)
                    await deactivateLocalAccount(clearOfflineFallback: true)
                    return
                default: break
                }
            }
            if !sessionRestoreFailed, localAccountID != nil {
                AppFeedbackCenter.shared.show("暂时无法连接，已显示本地内容", kind: .info)
            }
            sessionRestoreFailed = true
        }
    }

    func login(username: String, password: String, turnstileToken: String = "") async throws {
        do {
            let body = try APIClient.shared.jsonBody(["username": username, "password": password, "turnstileToken": turnstileToken])
            let r: LoginResponse = try await APIClient.shared.post("/api/auth/login", body: body)
            APIClient.shared.token = r.token
            await activateAccount(r.user)
            sessionRestoreFailed = false
            syncAccountStateInBackground()
        } catch {
            throw error
        }
    }

    func loginWithPasskey(username: String) async throws {
        let response = try await PasskeyService.shared.login(username: username, remember: true)
        guard !response.token.isEmpty else { throw APIError.invalidResponse }
        APIClient.shared.token = response.token
        await activateAccount(response.user)
        sessionRestoreFailed = false
        syncAccountStateInBackground()
    }

    func register(username: String, password: String, invite: String, turnstileToken: String = "") async throws {
        do {
            var payload: [String: String] = ["username": username, "password": password, "turnstileToken": turnstileToken]
            if !invite.isEmpty { payload["invite"] = invite }
            let body = try APIClient.shared.jsonBody(payload)
            let r: LoginResponse = try await APIClient.shared.post("/api/auth/register", body: body)
            APIClient.shared.token = r.token
            await activateAccount(r.user)
            sessionRestoreFailed = false
            syncAccountStateInBackground()
        } catch {
            throw error
        }
    }

    func updateProfile(displayName: String, bio: String) async throws {
        if let error = AccountPolicy.profileError(displayName: displayName, bio: bio) {
            throw APIError.http(status: 400, message: error)
        }
        let body = try APIClient.shared.jsonBody([
            "displayName": displayName.trimmingCharacters(in: .whitespacesAndNewlines),
            "bio": bio.trimmingCharacters(in: .whitespacesAndNewlines),
        ])
        try await updateAccount("PUT", "/api/auth/me", body: body)
    }

    func updateAvatar(_ imageData: Data) async throws {
        guard !imageData.isEmpty, imageData.count <= 1_024 * 1_024 else {
            throw APIError.http(status: 400, message: "头像不能超过 1MB")
        }
        let boundary = "Boundary-\(UUID().uuidString)"
        var body = Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"avatar\"; filename=\"avatar.jpg\"\r\nContent-Type: image/jpeg\r\n\r\n".utf8)
        body.append(imageData)
        body.append(Data("\r\n--\(boundary)--\r\n".utf8))
        try await updateAccount(
            "PUT", "/api/auth/avatar", body: body,
            contentType: "multipart/form-data; boundary=\(boundary)"
        )
    }

    func removeAvatar() async throws {
        try await updateAccount("DELETE", "/api/auth/avatar")
    }

    private func updateAccount(_ method: String, _ path: String, body: Data? = nil, contentType: String? = nil) async throws {
        guard !isUpdatingAccount, let userID = user?.id, let token = APIClient.shared.token else {
            throw CancellationError()
        }
        isUpdatingAccount = true
        defer { isUpdatingAccount = false }
        let response: MeResponse = try await APIClient.shared.request(
            method, path, body: body, auth: true, contentType: contentType, expectedToken: token
        )
        guard APIClient.shared.token == token, user?.id == userID, response.user.id == userID else {
            throw CancellationError()
        }
        user = response.user
    }

    func changePassword(current: String, new: String, confirmation: String) async throws {
        if let error = AccountPolicy.passwordError(current: current, new: new, confirmation: confirmation) {
            throw APIError.http(status: 400, message: error)
        }
        guard !isUpdatingAccount, let userID = user?.id, let token = APIClient.shared.token else {
            throw CancellationError()
        }
        isUpdatingAccount = true
        defer { isUpdatingAccount = false }
        await ReaderSettingsStore.shared.flush()
        await ReaderProgressStore.shared.flush()
        await ReadingStatsStore.shared.flush()
        guard APIClient.shared.beginTokenRotation(expectedToken: token) else { throw CancellationError() }
        defer { APIClient.shared.finishTokenRotation(expectedToken: token) }
        let body = try APIClient.shared.jsonBody(["currentPassword": current, "newPassword": new])
        let response: LoginResponse = try await APIClient.shared.request(
            "POST", "/api/auth/change-password", body: body, auth: true, expectedToken: token
        )
        guard APIClient.shared.token == token, user?.id == userID, response.user.id == userID else {
            throw CancellationError()
        }
        guard !response.token.isEmpty else { throw APIError.invalidResponse }
        APIClient.shared.token = response.token
        user = response.user
        ContentAccessStore.shared.activate(token: response.token)
        OfflineReadingStore.shared.activate(userID: userID, token: response.token)
    }

    func logout() async {
        // 各 store 在 deactivate 中持久化；注销不等待待发队列清空。
        if let token = APIClient.shared.token {
            APIClient.shared.revokeSessionInBackground(token: token)
        }
        APIClient.shared.token = nil
        requiresLogin = true
        user = nil
        sessionRestoreFailed = false
        await deactivateLocalAccount(clearOfflineFallback: true)
    }

    func logoutAll() async throws {
        let token = APIClient.shared.token
        guard let token else { throw APIError.unauthorized }
        let _: EmptyResponse = try await APIClient.shared.request(
            "POST", "/api/auth/logout-all", auth: true, expectedToken: token, timeout: 8
        )
        guard APIClient.shared.token == token else { return }
        APIClient.shared.token = nil
        requiresLogin = true
        user = nil
        sessionRestoreFailed = false
        await deactivateLocalAccount(clearOfflineFallback: true)
    }

    private func activateAccount(_ user: User) async {
        let activationToken = APIClient.shared.token
        let resuming = localAccountID == user.id
        if resuming {
            ContentAccessStore.shared.resumeVerifiedSession(token: activationToken)
        } else {
            ContentAccessStore.shared.activate(token: activationToken)
            await APIClient.shared.setChapterCacheScope(userID: user.id)
        }
        guard APIClient.shared.token == activationToken else { return }
        OfflineReadingStore.shared.activate(userID: user.id, token: activationToken)
        if !resuming {
            try? await OfflineReadingStore.shared.migrateLegacyDownloads()
            guard APIClient.shared.token == activationToken else { return }
            ReaderSettingsStore.shared.activate(userID: user.id)
            ReaderProgressStore.shared.activate(userID: user.id)
            ReadingStatsStore.shared.activate(userID: user.id)
        }
        AdminAITaskCoordinator.shared.activate(userID: user.id)
        sessionExpired = false
        requiresLogin = false
        self.user = user
        if resuming {
            if sessionRestoreFailed { refreshRevision = UUID() }
            // 先完成同账号身份切换，避免扫描下载期间个人资料、统计和阅读会话失去归属。
            Task { try? await OfflineReadingStore.shared.migrateLegacyDownloads() }
        }
        LibraryWidgetStore.shared.activate(userID: user.id)
        ReadingReminderStore.shared.activate(userID: user.id)
    }

    /// 账号已经可用后再同步非关键数据，避免认证冷启动和登录按钮被网络延迟拖住。
    private func syncAccountStateInBackground() {
        Task { @MainActor in
            async let settings: Void = ReaderSettingsStore.shared.syncFromServer()
            async let progress: Void = ReaderProgressStore.shared.flush()
            async let stats: Void = ReadingStatsStore.shared.flush()
            _ = await (settings, progress, stats)
        }
    }

    private func deactivateLocalAccount(clearOfflineFallback: Bool) async {
        pathUnavailable = false
        LibraryWidgetStore.shared.deactivate()
        ReadingReminderStore.shared.deactivate()
        ContentAccessStore.shared.activate(token: nil)
        OfflineReadingStore.shared.deactivate(clearOfflineFallback: clearOfflineFallback)
        ReaderSettingsStore.shared.deactivate()
        ReaderProgressStore.shared.deactivate()
        ReadingStatsStore.shared.deactivate()
        AdminAITaskCoordinator.shared.deactivate()
        // 所有账号状态在首次挂起前清理，避免异步清理回到后来登录的会话。
        await APIClient.shared.setChapterCacheScope(userID: nil)
        if clearOfflineFallback { await ReaderSnapshot.disk.removeAll() }
    }

    private func activateOfflineFallbackIfAvailable() async {
        guard let token = APIClient.shared.token,
              let userID = OfflineReadingStore.shared.activateLastKnownAccountForOffline(token: token)
        else {
            await deactivateLocalAccount(clearOfflineFallback: false)
            return
        }
        await APIClient.shared.setChapterCacheScope(userID: userID)
        guard APIClient.shared.token == token, OfflineReadingStore.shared.activeUserID == userID else { return }
        ReaderSettingsStore.shared.activate(userID: userID)
        ReaderProgressStore.shared.activate(userID: userID)
        ReadingStatsStore.shared.activate(userID: userID)
        if let cache = ReaderSnapshot(),
           let summary = await cache.read(ProfileSummary.self, key: "profile-summary"),
           cache.isCurrent, localAccountID == summary.id {
            savedProfile = summary
        }
    }
}
