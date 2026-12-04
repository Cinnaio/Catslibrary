import SwiftUI

struct AdminSourceRelayStatus: View {
    let source: ScrapeSourceCapability
    @Environment(\.scenePhase) private var scenePhase
    @State private var status: SourceRelayStatus?
    @State private var loading = false
    @State private var checking = false
    @State private var failed = false
    @State private var message: String?

    var body: some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 12) {
                if let status {
                    checkDetail("中转服务", status.relay)
                    checkDetail("样本正文", status.chapter)
                    if status.state != "not_configured" && status.state != "invalid_configuration" {
                        Button {
                            Task { await load(manual: true) }
                        } label: {
                            if checking {
                                HStack {
                                    AdminInlineProgress()
                                    Text("正在检查…")
                                }
                                .frame(minHeight: 44)
                            } else {
                                Text("立即检查").frame(minHeight: 44)
                            }
                        }
                        .buttonStyle(.borderless)
                        .disabled(loading)
                    }
                }
                if failed {
                    Text(status == nil ? "读取中转状态失败，请重试。" : "读取失败，仍显示上次读到的结果。")
                        .font(.footnote)
                        .foregroundStyle(ReadingSpace.profileMuted)
                    Button("重新读取") {
                        Task { await load() }
                    }
                    .buttonStyle(.borderless)
                    .frame(minHeight: 44)
                    .disabled(loading)
                } else if let message {
                    Text(message).font(.footnote).foregroundStyle(ReadingSpace.profileMuted)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            }
            .padding(.vertical, 8)
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                Text("\(source.name)中转").font(.subheadline.weight(.medium))
                Text(summary)
                    .font(.footnote)
                    .foregroundStyle(ReadingSpace.profileMuted)
            }
            .frame(minHeight: 44, alignment: .leading)
            .accessibilityElement(children: .combine)
        }
        .task(id: scenePhase) {
            guard scenePhase == .active else { return }
            while !Task.isCancelled {
                await load()
                do { try await Task.sleep(for: .seconds(30)) } catch { return }
            }
        }
    }

    private var summary: String {
        if failed { return "状态读取失败" }
        switch status?.state {
        case "healthy": return "正文探测正常"
        case "degraded": return ["正文探测异常", failureLabel(status?.chapter.reason)].compactMap { $0 }.joined(separator: " · ")
        case "unavailable": return ["中转异常", failureLabel(status?.relay.reason)].compactMap { $0 }.joined(separator: " · ")
        case "not_configured": return "未配置"
        case "invalid_configuration": return "中转配置有误"
        case nil: return "正在读取"
        default: return "待确认"
        }
    }

    private func failureLabel(_ reason: String?) -> String? {
        switch reason {
        case "timeout": return "中转请求超时"
        case "unreachable": return "无法连接中转"
        case "relay_access_denied": return "中转拒绝访问"
        case "relay_auth": return "中转鉴权失败"
        case "relay_response": return "中转响应异常"
        case "relay_credentials": return "中转凭据不可用"
        case "rate_limited": return "请求受限，等待冷却"
        case "sample_unavailable": return "样本章节不可用"
        case "upstream_restricted": return "番茄上游限制请求"
        case "upstream_auth": return "番茄上游要求登录"
        case "sign_failed": return "中转签名失败"
        case "chapter_failed": return "正文读取失败"
        default: return nil
        }
    }

    private func checkLabel(_ check: SourceRelayStatus.Check) -> String {
        switch check.state {
        case "ok": return "正常"
        case "failed": return failureLabel(check.reason) ?? "检查失败"
        case "stale": return "结果已过期"
        default: return "尚未检查"
        }
    }

    private func checkDetail(_ title: String, _ check: SourceRelayStatus.Check) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(title).font(.subheadline.weight(.medium))
            Text(checkLabel(check))
            if let checkedAt = check.checkedAt {
                let duration = check.elapsedMs.map { " · \($0) 毫秒" } ?? ""
                Text("最近检查 \(AdminFormat.dateTime(checkedAt))\(duration)")
                    .foregroundStyle(ReadingSpace.profileMuted)
            }
            if let lastSuccess = check.lastSuccessAt, check.state != "ok" {
                Text("上次成功 \(AdminFormat.dateTime(lastSuccess))")
                    .foregroundStyle(ReadingSpace.profileMuted)
            }
        }
        .font(.footnote)
        .accessibilityElement(children: .combine)
    }

    private func load(manual: Bool = false) async {
        guard !loading else { return }
        loading = true
        checking = manual
        if manual { message = nil }
        defer {
            loading = false
            checking = false
        }
        do {
            if manual {
                let response = try await AdminAPI.checkScrapeSourceRelay(sourceId: source.id)
                guard !Task.isCancelled else { return }
                status = response.status
                if response.checked.contains("chapter") {
                    message = "检查完成。"
                } else if response.status.relay.state != "ok" {
                    message = "中转可用后继续探测正文。"
                } else {
                    message = "正文探测间隔未到，显示上次结果。"
                }
            } else {
                let next = try await AdminAPI.scrapeSourceRelayStatus(sourceId: source.id)
                guard !Task.isCancelled else { return }
                status = next
            }
            failed = false
        } catch {
            guard !Task.isCancelled else { return }
            failed = true
            message = nil
        }
    }
}
