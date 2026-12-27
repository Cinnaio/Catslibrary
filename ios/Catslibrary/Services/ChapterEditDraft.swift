import CryptoKit
import Foundation

struct ChapterEditDraft: Codable, Equatable {
    var order = 1
    var title = ""
    var content = ""
    var revision: String?
}

struct ChapterDraftFile: Equatable {
    let url: URL

    init?(site: String, user: String, novel: String, chapter: String?, directory: URL = .applicationSupportDirectory) {
        guard !site.isEmpty, !user.isEmpty, !novel.isEmpty else { return nil }
        let parts = [site, user, novel, chapter.map { "edit:" + $0 } ?? "new"]
        let key = parts.map { Data($0.utf8).base64EncodedString() }.joined(separator: ".")
        let name = SHA256.hash(data: Data(key.utf8)).map { String(format: "%02x", $0) }.joined()
        url = directory.appending(path: "ChapterDrafts").appending(path: name)
    }

    func read() throws -> ChapterEditDraft? {
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        return try JSONDecoder().decode(ChapterEditDraft.self, from: Data(contentsOf: url))
    }

    func write(_ draft: ChapterEditDraft?) throws {
        let manager = FileManager.default
        guard let draft else {
            if manager.fileExists(atPath: url.path) { try manager.removeItem(at: url) }
            return
        }
        var folder = url.deletingLastPathComponent()
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        try JSONEncoder().encode(draft).write(to: url, options: [.atomic, .completeFileProtection])
    }
}
