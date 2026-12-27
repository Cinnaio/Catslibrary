import CryptoKit
import Foundation

/// 章节数据的持久化缓存。
public actor ChapterDiskCache {
    public static let shared = ChapterDiskCache(maxBytes: CacheStoragePolicy.load().chapterBytes)

    private let fileManager: FileManager
    private let directoryURL: URL
    private var maxBytes: Int64
    private let offlineDirectoryURL: URL
    private struct Entry {
        let bytes: Int64
        var lastAccess: Date
    }
    // 首次使用时扫描一次，之后由同一个 actor 增量维护普通缓存预算。
    private var entries: [URL: Entry]?
    private var automaticBytes: Int64 = 0

    public enum OfflineWriteDecision: Sendable {
        case keep, replace, archiveAndReplace
    }

    public struct ArchivedCopy: Sendable {
        public let data: Data
        public let replacedAt: Date
    }

    public init(
        directoryURL: URL? = nil,
        maxBytes: Int64 = 64 * 1024 * 1024,
        fileManager: FileManager = .default
    ) {
        self.fileManager = fileManager
        if let directoryURL {
            // Test/custom locations remain self-contained while still exercising
            // the same versioned, account-scoped layout as the shared cache.
            self.directoryURL = directoryURL.appendingPathComponent("v2", isDirectory: true)
            self.offlineDirectoryURL = directoryURL.appendingPathComponent("offline-v1", isDirectory: true)
        } else {
            let cachesURL = fileManager.urls(for: .cachesDirectory, in: .userDomainMask)[0]
            // v1 used one flat directory and could not be associated with an
            // account. Remove it once so an upgrade cannot leave stale unscoped
            // chapter data behind on the device.
            let legacyURL = cachesURL.appendingPathComponent("CatslibraryChapters", isDirectory: true)
            try? fileManager.removeItem(at: legacyURL)
            self.directoryURL = cachesURL.appendingPathComponent("CatslibraryChaptersV2", isDirectory: true)
            let support = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            self.offlineDirectoryURL = support.appendingPathComponent("CatslibraryOfflineChaptersV1", isDirectory: true)
        }
        self.maxBytes = max(1, maxBytes)
    }

    /// Read a chapter from one account's namespace.
    /// The default scope keeps the Core API source-compatible for standalone users/tests.
    public func data(for key: String, scope: String = "default") -> Data? {
        let saved = offlineURL(for: key, scope: scope)
        let url = fileManager.fileExists(atPath: saved.path) ? saved : fileURL(for: key, scope: scope)
        guard let data = try? Data(contentsOf: url) else {
            if !fileManager.fileExists(atPath: url.path) { forget(url) }
            return nil
        }

        let now = Date()
        try? fileManager.setAttributes(
            [.modificationDate: now],
            ofItemAtPath: url.path
        )
        if entries?[url] != nil { entries?[url]?.lastAccess = now }
        return data
    }

    public func contains(_ key: String, scope: String = "default") -> Bool {
        fileManager.fileExists(atPath: offlineURL(for: key, scope: scope).path)
            || fileManager.fileExists(atPath: fileURL(for: key, scope: scope).path)
    }

    @discardableResult public func remove(_ key: String, scope: String = "default") -> Bool {
        guard !key.isEmpty else { return false }
        // Keep the offline body available for retry if removal of another copy fails.
        let cached = fileURL(for: key, scope: scope)
        for url in [cached, historyURL(for: key, scope: scope), offlineURL(for: key, scope: scope)] {
            do { try fileManager.removeItem(at: url) }
            catch CocoaError.fileNoSuchFile { /* Already absent. */ }
            catch { return false }
            if url == cached { forget(url) }
        }
        return true
    }

    public func store(_ data: Data, for key: String, scope: String = "default",
                      compare: (@Sendable (Data, Data) -> OfflineWriteDecision)? = nil) {
        // Keep an existing download current even when automatic caching is disabled/small.
        if containsOffline(key, scope: scope) {
            do {
                try storeOffline(data, for: key, scope: scope, compare: compare)
                return
            } catch {
                // Online reading can continue even if the persistent copy cannot be updated.
            }
        }
        guard !key.isEmpty, Int64(data.count) <= maxBytes else { return }
        loadIndexIfNeeded()

        do {
            let scopeURL = scopeDirectoryURL(for: scope)
            try fileManager.createDirectory(
                at: scopeURL,
                withIntermediateDirectories: true
            )
            let url = fileURL(for: key, scope: scope)
            try data.write(to: url, options: [.atomic])
            forget(url)
            entries?[url] = Entry(bytes: Int64(data.count), lastAccess: Date())
            automaticBytes += Int64(data.count)
            evictIfNeeded()
        } catch {
            // 缓存失败不能影响在线阅读。
        }
    }

    /// Clear automatic caches only. Explicit downloads survive this action.
    public func removeAll() {
        try? fileManager.removeItem(at: directoryURL)
        entries = nil
        automaticBytes = 0
    }

    /// Remove only one account namespace, leaving other accounts' offline data intact.
    public func removeAll(scope: String) {
        try? fileManager.removeItem(at: scopeDirectoryURL(for: scope))
        entries = nil
        automaticBytes = 0
        let sample = offlineURL(for: "", scope: scope).deletingLastPathComponent()
        try? fileManager.removeItem(at: sample)
    }

    public func setMaxBytes(_ bytes: Int64) {
        maxBytes = max(1, bytes)
        evictIfNeeded()
    }

    public func containsOffline(_ key: String, scope: String) -> Bool {
        fileManager.fileExists(atPath: offlineURL(for: key, scope: scope).path)
    }

    public func offlineData(for key: String, scope: String) -> Data? {
        try? Data(contentsOf: offlineURL(for: key, scope: scope))
    }

    /// Throws on write failure: a failed download must never be reported as saved.
    public func storeOffline(_ data: Data, for key: String, scope: String,
                             compare: (@Sendable (Data, Data) -> OfflineWriteDecision)? = nil) throws {
        let url = offlineURL(for: key, scope: scope)
        var directory = url.deletingLastPathComponent()
        try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try directory.setResourceValues(values)
        if let compare, fileManager.fileExists(atPath: url.path) {
            let previous = try Data(contentsOf: url)
            switch compare(previous, data) {
            case .keep: return
            case .replace: break
            case .archiveAndReplace:
                let folder = historyURL(for: key, scope: scope)
                try fileManager.createDirectory(at: folder, withIntermediateDirectories: true)
                let digest = SHA256.hash(data: previous).map { String(format: "%02x", $0) }.joined()
                let archived = folder.appendingPathComponent(digest)
                if !fileManager.fileExists(atPath: archived.path) {
                    try previous.write(to: archived, options: [.atomic])
                }
            }
        }
        try data.write(to: url, options: [.atomic])
        // Once preserved, the evictable copy need not consume the automatic budget.
        try? fileManager.removeItem(at: fileURL(for: key, scope: scope))
        if !fileManager.fileExists(atPath: fileURL(for: key, scope: scope).path) {
            forget(fileURL(for: key, scope: scope))
        }
    }

    public func offlineHistory(for key: String, scope: String) -> [ArchivedCopy] {
        let root = historyURL(for: key, scope: scope)
        let files = (try? fileManager.contentsOfDirectory(at: root, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        return files.compactMap { url in
            guard let data = try? Data(contentsOf: url),
                  let date = try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate else { return nil }
            return ArchivedCopy(data: data, replacedAt: date)
        }.sorted { $0.replacedAt > $1.replacedAt }
    }

    /// Move a legacy download out of the evictable cache without needing the network.
    @discardableResult
    public func preserveOffline(_ key: String, scope: String) throws -> Bool {
        if containsOffline(key, scope: scope) { return true }
        let source = fileURL(for: key, scope: scope)
        guard fileManager.fileExists(atPath: source.path) else { return false }
        let data = try Data(contentsOf: source)
        try storeOffline(data, for: key, scope: scope)
        return true
    }

    public struct Usage: Sendable {
        public let automaticBytes: Int64
        public let offlineBytes: Int64
    }

    public func usage(scope: String? = nil) -> Usage {
        // 用户主动检查用量时也校正系统在应用外清理 Caches 造成的索引偏差。
        entries = nil
        loadIndexIfNeeded()
        let offline = scope.map { offlineURL(for: "", scope: $0).deletingLastPathComponent() }
            ?? offlineDirectoryURL
        return Usage(automaticBytes: automaticBytes, offlineBytes: directorySize(offline))
    }

    private func directorySize(_ url: URL) -> Int64 {
        guard let files = fileManager.enumerator(at: url, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey]) else { return 0 }
        var total: Int64 = 0
        for case let file as URL in files {
            if let values = try? file.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey]), values.isRegularFile == true {
                total += Int64(values.fileSize ?? 0)
            }
        }
        return total
    }

    private func offlineURL(for key: String, scope: String) -> URL {
        let account = SHA256.hash(data: Data(scope.utf8)).map { String(format: "%02x", $0) }.joined()
        let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        return offlineDirectoryURL.appendingPathComponent(account, isDirectory: true).appendingPathComponent(name)
    }

    private func historyURL(for key: String, scope: String) -> URL {
        offlineURL(for: key, scope: scope).appendingPathExtension("history")
    }

    private func scopeDirectoryURL(for scope: String) -> URL {
        let digest = SHA256.hash(data: Data(scope.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
        return directoryURL.appendingPathComponent(digest, isDirectory: true)
    }

    private func fileURL(for key: String, scope: String) -> URL {
        let digest = SHA256.hash(data: Data(key.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
        return scopeDirectoryURL(for: scope).appendingPathComponent(digest, isDirectory: false)
    }

    private func loadIndexIfNeeded() {
        guard entries == nil else { return }
        entries = [:]
        automaticBytes = 0
        guard let scopeURLs = try? fileManager.contentsOfDirectory(
            at: directoryURL,
            includingPropertiesForKeys: [.isDirectoryKey],
            options: [.skipsHiddenFiles]
        ) else { return }

        for scopeURL in scopeURLs {
            guard let scopeValues = try? scopeURL.resourceValues(forKeys: [.isDirectoryKey]),
                  scopeValues.isDirectory == true,
                  let urls = try? fileManager.contentsOfDirectory(
                      at: scopeURL,
                      includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey],
                      options: [.skipsHiddenFiles]
                  )
            else { continue }

            for url in urls {
                guard let values = try? url.resourceValues(
                    forKeys: [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
                ), values.isRegularFile == true else { continue }
                let size = Int64(values.fileSize ?? 0)
                entries?[url] = Entry(bytes: size, lastAccess: values.contentModificationDate ?? .distantPast)
                automaticBytes += size
            }
        }

    }

    private func forget(_ url: URL) {
        if let previous = entries?.removeValue(forKey: url) {
            automaticBytes -= previous.bytes
        }
    }

    private func evictIfNeeded() {
        loadIndexIfNeeded()
        guard automaticBytes > maxBytes, let entries else { return }
        for (url, _) in entries.sorted(by: { $0.value.lastAccess < $1.value.lastAccess }) {
            guard automaticBytes > maxBytes else { break }
            do {
                try fileManager.removeItem(at: url)
                forget(url)
            } catch {
                if !fileManager.fileExists(atPath: url.path) { forget(url) }
                continue
            }
        }
    }
}
