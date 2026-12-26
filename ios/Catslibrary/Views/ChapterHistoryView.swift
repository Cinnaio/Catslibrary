import SwiftUI
import CatslibraryCore

struct ChapterHistoryView: View {
    let chapter: ChapterFull
    let offlineOnly: Bool
    let userID: String?
    let signedIn: Bool

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var local: [LocalChapterCopy] = []
    @State private var online: [ChapterBodyVersion] = []
    @State private var before: Int?
    @State private var onlineLoaded = false
    @State private var loading = false
    @State private var error: String?
    @State private var opened: OpenedCopy?

    private struct OpenedCopy: Identifiable {
        let id = UUID()
        let title: String
        let label: String
        let paragraphs: [String]
    }

    var body: some View {
        NavigationStack {
            ReaderPanelPage(prefersSoftTopEdgeOnIPad: true) {
                if dynamicTypeSize.isAccessibilitySize {
                    ReaderPanelHeading("章节版本历史", detail: chapter.title)
                } else {
                    ReaderPanelNote(chapter.title)
                }
                if !local.isEmpty {
                    ReaderPanelSection("本机版本") {
                        ForEach(Array(local.enumerated()), id: \.offset) { index, copy in
                            let label = copy.replacedAt == nil ? "本机当前版本" : "曾下载的版本"
                            let description = label + " · " + versionName(copy.chapter.contentRevision)
                            versionRow(title: copy.chapter.title, label: description,
                                       date: dateCaption(copy.replacedAt, label: "本机替换于"), index: index) {
                                show(title: copy.chapter.title, label: description, content: copy.chapter.content)
                            }
                        }
                    }
                } else if offlineOnly {
                    ReaderPanelNote("本机暂无可读的章节版本。")
                }
                if signedIn {
                    ReaderPanelSection("服务器版本") {
                        ForEach(Array(online.enumerated()), id: \.element.id) { index, item in
                            versionRow(title: item.title, label: onlineLabel(item),
                                       date: dateCaption((item.savedAt ?? item.replacedAt).map { Date(timeIntervalSince1970: Double($0) / 1000) },
                                                         label: item.savedAt != nil ? "保存于" : "被替换于"),
                                       index: index) {
                                Task { await openOnline(item) }
                            }
                        }
                        if loading { AppLoadingState("正在读取章节版本", placement: online.isEmpty ? .page : .inline, skeleton: .rows) }
                        if let error { ReaderPanelNote(error) }
                        if !onlineLoaded || before != nil {
                            Button(onlineLoaded ? "查看更早版本" : "联网查看历史", systemImage: "clock") {
                                Task { await loadOnline() }
                            }
                            .buttonStyle(ReaderPanelInlineButtonStyle())
                            .disabled(loading)
                        }
                    }
                }
            }
            .readerPanelToolbar(title: dynamicTypeSize.isAccessibilitySize ? nil : "章节版本历史",
                                closeIdentifier: "reader.history.close", onClose: { dismiss() })
        }
        .presentationBackground(ReadingSpace.profilePaper)
        .sheet(item: $opened) { opened in
            NavigationStack {
                ReaderPanelPage(prefersSoftTopEdgeOnIPad: true) {
                    ReaderPanelHeading(opened.title, detail: opened.label)
                    if opened.paragraphs.isEmpty { ReaderPanelNote("这一版没有正文。") }
                    LazyVStack(alignment: .leading, spacing: 14) {
                        ForEach(Array(opened.paragraphs.enumerated()), id: \.offset) { _, paragraph in
                            Text(paragraph).font(serifFont(.body, .regular))
                                .foregroundStyle(ReadingSpace.ink)
                        }
                    }
                    .textSelection(.enabled)
                }
                .readerPanelToolbar(title: nil, closeIdentifier: "reader.history.version.close",
                                    onClose: { self.opened = nil })
            }
            .presentationBackground(ReadingSpace.profilePaper)
        }
        .task {
            if let userID {
                local = (try? await APIClient.shared.localChapterHistory(id: chapter.id, userID: userID)) ?? []
            }
            if signedIn && !offlineOnly { await loadOnline() }
        }
    }

    private func versionRow(title: String, label: String, date: String?, index: Int, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 4) {
                    Text(label).font(.subheadline.weight(.semibold)).foregroundStyle(ReadingSpace.ink)
                    Text(title).font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    if let date {
                        Text(date)
                            .font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                    }
                }
                Spacer(minLength: 0)
                Image(systemName: "chevron.right").foregroundStyle(ReadingSpace.profileMuted).accessibilityHidden(true)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(loading)
        .readingSpaceEntrance(index)
    }

    private func dateCaption(_ date: Date?, label: String) -> String? {
        date.map { label + " " + $0.formatted(date: .abbreviated, time: .shortened) }
    }

    private func versionName(_ revision: Int?) -> String {
        revision.map { "正文修订 \($0)" } ?? "早期记录"
    }

    private func onlineLabel(_ version: ChapterBodyVersion) -> String {
        version.current ? "服务器当前版本 · " + versionName(version.revision) : versionName(version.revision)
    }

    private func show(title: String, label: String, content: String) {
        opened = OpenedCopy(title: title, label: label, paragraphs: OfflineChapterText.paragraphs(in: content))
    }

    private var historyPath: String { "/api/chapters/\(chapter.id)/history" }

    private func loadOnline() async {
        guard !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            let path = historyPath + (before.map { "?before=\($0)" } ?? "")
            let response: ChapterBodyHistoryResponse = try await APIClient.shared.getChapterHistory(path, offlineScope: offlineOnly)
            guard !Task.isCancelled else { return }
            online.append(contentsOf: response.items)
            before = response.nextBefore
            onlineLoaded = true
        } catch is CancellationError {
        } catch {
            self.error = "读取版本失败：\(AppCopy.friendlyError(error))"
        }
    }

    private func openOnline(_ version: ChapterBodyVersion) async {
        guard !loading else { return }
        loading = true
        error = nil
        defer { loading = false }
        do {
            let response: ChapterBodyVersionResponse = try await APIClient.shared.getChapterHistory(
                historyPath + "/\(version.revision)", offlineScope: offlineOnly)
            guard !Task.isCancelled else { return }
            show(title: response.version.title, label: onlineLabel(response.version), content: response.content)
        } catch is CancellationError {
        } catch {
            self.error = "打开正文失败：\(AppCopy.friendlyError(error))"
        }
    }
}
