import Foundation

struct NovelFollowup: Decodable {
    let blockedReason: String?
    let enabled: Bool
    let intervalHours: Int
    let nextCheckAt: Int64
    let checkedAt: Int64
    let result: String
    let message: String
    let addedCount: Int
    let hasConfig: Bool
    let ongoing: Bool
    let jobId: String?
    let sourceUrl: String?
    let backupLabel: String?
    let backupRunning: Bool?
    let hasChapterOrigins: Bool?
    let paths: [NovelFollowupPath]?

    var isRunning: Bool { result == "running" || backupRunning == true }
}

struct NovelFollowupPath: Decodable, Identifiable {
    struct Chapter: Decodable {
        let order: Int
        let title: String
    }
    struct Primary: Decodable {
        let label: String
        let status: String
        let message: String
        let addedCount: Int
        let chapters: [Chapter]

        var isRunning: Bool { !["completed", "partial", "failed", "cancelled"].contains(status) }
        var statusLabel: String {
            switch status {
            case "completed": return addedCount > 0 ? "已入库 \(addedCount) 章" : "检查完成 · 无新增"
            case "partial": return "部分完成 · 已入库 \(addedCount) 章"
            case "failed": return "检查失败"
            case "cancelled": return "已取消"
            default: return "正在检查"
            }
        }
    }
    struct Backup: Decodable {
        let label: String
        let status: String
        let message: String?
        let fileName: String?
        let previewId: String?
        let addedCount: Int
        let chapters: [Chapter]

        var isRunning: Bool { status == "waiting" || status == "checking" }
        var needsReview: Bool { status == "review" || status == "manual-download" }
        var statusLabel: String {
            if status == "rolled-back" { return "本批次已撤回" }
            if addedCount > 0 { return "已补 \(addedCount) 章" }
            switch status {
            case "waiting": return "等待网页完成"
            case "checking": return "检查目录与正文"
            case "skipped": return "本次未检查"
            case "no-file": return "未找到匹配文件"
            case "unchanged": return "没有可补的新章"
            case "review": return "待确认"
            case "added": return "补章完成"
            case "manual-download": return "下载需人工接续"
            case "failed": return "检查失败"
            default: return "等待更新状态"
            }
        }
    }
    let jobId: String
    let startedAt: Int64
    let taskAvailable: Bool
    let primary: Primary
    let backup: Backup
    var id: String { jobId }
    var isRunning: Bool { primary.isRunning || backup.isRunning }
    var addedCount: Int { primary.addedCount + (backup.status == "rolled-back" ? 0 : backup.addedCount) }
    var backupStatusLabel: String {
        backup.status == "waiting" && !primary.isRunning ? "等待检查目录" : backup.statusLabel
    }
    var libraryStatusLabel: String {
        if isRunning { return "更新进行中" }
        return addedCount > 0 ? "本次入库 \(addedCount) 章" : "本次未入库"
    }
}

struct NovelFileSources: Decodable {
    struct Source: Decodable, Identifiable {
        let id: String
        let name: String
        let enabled: Bool
        let intervalHours: Int
        let checkedAt: Int64
        let nextCheckAt: Int64
        let error: String
    }
    struct Binding: Decodable, Identifiable {
        struct Result: Decodable {
            let status: String
            let message: String?
            let fileName: String?
            let runId: String?
        }
        let id: String
        let sourceId: String
        let novelId: String
        let updateMode: String?
        let updateResult: Result?
        let updating: Bool?
    }
    let sources: [Source]
    let bindings: [Binding]
}
