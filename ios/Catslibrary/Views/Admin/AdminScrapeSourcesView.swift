import SwiftUI
import CatslibraryCore

struct AdminScrapeSourcesView: View {
    @State private var sources: [ScrapeSourceCapability]?
    @State private var selectedAccount: ScrapeSourceCapability?
    @State private var requests = ListRequestGuard<Bool>()
    @State private var errorMessage: String?

    var body: some View {
        AdminWorkspaceList {
            AdminWorkspaceHeading("源管理")
            sourceContent
        }
        .refreshable { await load() }
        .task { await load() }
        .sheet(item: $selectedAccount) { source in
            SourceAccountSheet(source: source)
                .presentationBackground(ReadingSpace.profilePaper)
        }
    }

    @ViewBuilder
    private var sourceContent: some View {
        if let errorMessage {
            LoadErrorNotice(message: errorMessage, isLoading: requests.isLoading) {
                Task { await load() }
            }
        }
        if let sources {
            if sources.isEmpty && errorMessage == nil {
                ContentUnavailableView(
                    "暂无可管理的书源",
                    systemImage: "antenna.radiowaves.left.and.right",
                    description: Text("站点提供书源账号或中转状态后，会显示在这里。")
                )
            }
            ForEach(sources) { source in
                if source.relayStatus == true {
                    AdminSourceRelayStatus(source: source)
                }
                if source.account {
                    Button {
                        selectedAccount = source
                    } label: {
                        AdminWorkspaceEntry("\(source.name) 账号", systemImage: "person.badge.key")
                    }
                    .buttonStyle(.borderless)
                }
            }
        } else if errorMessage == nil {
            AppLoadingState("正在读取书源…", skeleton: .rows)
                .frame(maxWidth: .infinity, minHeight: 160)
        }
    }

    private func load() async {
        let ticket = requests.begin(true)
        defer { requests.finish(ticket) }
        do {
            let capabilities = try await AdminAPI.scrapeSourceCapabilities()
            guard !Task.isCancelled, requests.accepts(ticket, query: true) else { return }
            sources = capabilities.sources.filter { $0.relayStatus == true || $0.account }
            errorMessage = nil
        } catch {
            guard !Task.isCancelled, requests.accepts(ticket, query: true) else { return }
            errorMessage = AppCopy.friendlyError(error)
        }
    }
}
