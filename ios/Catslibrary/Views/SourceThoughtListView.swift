import SwiftUI
import Combine
import UIKit

private struct SourceCommentText: View {
    let text: String
    let emojis: [String: String]
    @ScaledMetric(relativeTo: .body) private var emojiSize: CGFloat = 24
    @State private var images: [URL: UIImage] = [:]

    var body: some View {
        let urls = emojis.compactMapValues(SourceThoughtsAPI.emojiURL)
        renderedText(urls)
            .font(.body)
            .lineSpacing(5)
            .fixedSize(horizontal: false, vertical: true)
            .textSelection(.enabled)
            .accessibilityLabel(Text(verbatim: text))
            .task(id: urls) {
                let pending = Set(urls.values).subtracting(images.keys)
                await withTaskGroup(of: (URL, Data?).self) { group in
                    for url in pending {
                        group.addTask { (url, await ImageCache.data(for: url)) }
                    }
                    for await (url, data) in group {
                        guard !Task.isCancelled else { return }
                        if let data, let image = UIImage(data: data) { images[url] = image }
                    }
                }
            }
    }

    private func renderedText(_ urls: [String: URL]) -> Text {
        guard !images.isEmpty else { return Text(verbatim: text) }
        var rendered = Text(verbatim: "")
        var start = text.startIndex
        while let tokenRange = text.range(of: #"\[[^\[\]\r\n]{1,16}\]"#, options: .regularExpression, range: start..<text.endIndex) {
            let prefix = Text(verbatim: String(text[start..<tokenRange.lowerBound]))
            let token = String(text[tokenRange])
            var part = Text(verbatim: token)
            if let url = urls[token], let bitmap = images[url]?.cgImage {
                let scaled = UIImage(cgImage: bitmap, scale: CGFloat(bitmap.width) / emojiSize, orientation: .up)
                part = Text(Image(uiImage: scaled).renderingMode(.original)).baselineOffset(-emojiSize * 0.12)
            }
            rendered = Text("\(rendered)\(prefix)\(part)")
            start = tokenRange.upperBound
        }
        return Text("\(rendered)\(Text(verbatim: String(text[start...])))")
    }
}

private struct SourceThoughtText: View {
    let item: SourceThought
    let label: String
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        HStack(alignment: .top, spacing: 12) {
            ThoughtAvatar(name: item.displayName, url: URL(string: item.avatarUrl))
            VStack(alignment: .leading, spacing: 8) {
                metadataLayout {
                    Text(item.displayName)
                        .font(.caption.weight(.medium))
                        .fixedSize(horizontal: false, vertical: true)
                    Text(label).font(.caption2)
                }
                .foregroundStyle(ReadingSpace.profileMuted)
                if let name = item.replyToName, !name.isEmpty {
                    Text("回复 \(name)").font(.caption).foregroundStyle(ReadingSpace.profileMuted)
                }
                SourceCommentText(text: item.text, emojis: item.emojis ?? [:])
                if !item.images.isEmpty {
                    ForEach(item.images, id: \.self) { value in
                        if let url = URL(string: value) {
                            CachedAsyncImage(url: url, targetSize: CGSize(width: 360, height: 360), previewTitle: "评论配图") { image in
                                image.resizable().scaledToFit().frame(maxHeight: 180)
                            } placeholder: { Label("评论配图", systemImage: "photo").frame(minHeight: 88) }
                            .accessibilityLabel("查看评论配图")
                        }
                    }
                }
                metadataLayout {
                    Text("\(item.likeCount) 人赞过")
                    Text(Date(timeIntervalSince1970: item.createdAt / 1000), style: .date)
                }.font(.caption2).foregroundStyle(ReadingSpace.profileMuted)
            }
        }.foregroundStyle(ReadingSpace.ink).frame(maxWidth: .infinity, alignment: .leading)
    }

    private var metadataLayout: AnyLayout {
        dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
            : AnyLayout(HStackLayout(alignment: .firstTextBaseline, spacing: 8))
    }
}
private struct SourceThoughtRow: View {
    let item: SourceThought
    let anchor: SourceThoughtAnchor
    let label: String
    @State private var expanded = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            SourceThoughtText(item: item, label: label)
            if item.replyCount > 0 {
                Button {
                    withAnimation(reduceMotion ? nil : AppMotion.state) { expanded.toggle() }
                } label: {
                    Text(expanded ? "收起回复" : "查看回复（\(item.replyCount)）")
                        .font(.subheadline).frame(minHeight: AppLayout.minimumTouchTarget)
                }
                .tint(AppTheme.primary)
                .padding(.leading, dynamicTypeSize.isAccessibilitySize ? 0 : 48)
                .accessibilityValue(expanded ? "已展开" : "已折叠")
                if expanded {
                    SourceReplyList(anchor: anchor, commentID: item.id, label: label)
                        .padding(.leading, dynamicTypeSize.isAccessibilitySize ? 0 : 48)
                }
            }
        }.padding(.vertical, 12)
    }
}
@MainActor private final class SourcePageStore: ObservableObject {
    @Published var page: SourceThoughtPage?
    @Published var loading = false
    @Published var error: String?
    private var generation = UUID()
    func load(anchor: SourceThoughtAnchor, cursor: String, commentID: String? = nil,
              refresh: Bool = false, animation: Animation? = nil) async {
        let generation = UUID()
        self.generation = generation
        withAnimation(animation) {
            loading = true
            error = nil
        }
        do {
            var next = try await SourceThoughtsAPI.page(anchor: anchor, cursor: cursor, commentID: commentID, refresh: refresh)
            guard !Task.isCancelled, self.generation == generation else { return }
            let old = page?.items ?? []
            let ids = Set(old.map(\.id))
            next.items = cursor.isEmpty ? next.items : old.map { item in
                next.items.first(where: { $0.id == item.id }) ?? item
            } + next.items.filter { !ids.contains($0.id) }
            // 回复与加载状态一起提交，让外层评论布局随回复区高度平滑调整。
            withAnimation(animation) {
                page = next
                loading = false
            }
        } catch {
            guard !Task.isCancelled, self.generation == generation else { return }
            withAnimation(animation) {
                self.error = "来源想法加载失败，请稍后重试。"
                loading = false
            }
        }
    }
}
private struct SourceReplyList: View {
    let anchor: SourceThoughtAnchor
    let commentID: String
    let label: String
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var store = SourcePageStore()
    @State private var cursor = ""
    @State private var attempt = 0
    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            ForEach(Array((store.page?.items ?? []).enumerated()), id: \.element.id) { index, item in
                SourceThoughtText(item: item, label: label)
                    .readingSpaceEntrance(index)
                    .transition(.identity)
            }
            SourcePageFooter(loading: store.loading, error: store.error, hasMore: store.page?.hasMore == true,
                onRetry: { attempt += 1 }, onMore: { cursor = store.page?.cursor ?? "" },
                loadingTitle: "正在加载回复…", reservesActionSpace: store.page == nil)
            if let page = store.page, let sync = page.sync {
                SourceThoughtSyncDetails(sync: sync, showsStatus: page.items.isEmpty && !sync.complete,
                                         refreshTitle: "更新回复", loading: store.loading) {
                    cursor = ""
                    attempt += 1
                }
            }
        }
        .task(id: "\(cursor):\(attempt)") {
            await store.load(anchor: anchor, cursor: cursor, commentID: commentID,
                             refresh: attempt > 0, animation: reduceMotion ? nil : AppMotion.state)
        }
    }
}

struct SourceThoughtSyncDetails: View {
    let sync: SourceThoughtSync
    let showsStatus: Bool
    let refreshTitle: String
    let loading: Bool
    let onRefresh: () -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        DisclosureGroup {
            VStack(alignment: .leading, spacing: 6) {
                if !showsStatus { Text(sync.summary) }
                if let updated = sync.updatedText { Text("更新于 \(updated)") }
                Button(action: onRefresh) {
                    Label(refreshTitle, systemImage: "arrow.clockwise")
                        .frame(minHeight: AppLayout.minimumTouchTarget)
                }
                .disabled(loading)
            }
            .font(.caption)
            .foregroundStyle(ReadingSpace.profileMuted)
            .frame(maxWidth: .infinity, alignment: .leading)
        } label: {
            Text(showsStatus ? sync.summary : "同步详情")
                .font(.footnote)
                .foregroundStyle(showsStatus ? ReadingSpace.profileMuted : AppTheme.primary)
                .fixedSize(horizontal: false, vertical: true)
                .frame(minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
        }
        .tint(AppTheme.primary)
        .transaction { transaction in
            if reduceMotion {
                transaction.animation = nil
                transaction.disablesAnimations = true
            }
        }
    }
}

private struct SourcePageFooter: View {
    let loading: Bool
    let error: String?
    let hasMore: Bool
    let onRetry: () -> Void
    let onMore: () -> Void
    var centeredLoadingMinHeight: CGFloat? = nil
    var loadingTitle = "正在加载来源想法…"
    var reservesActionSpace = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var showsAction: Bool { loading || error != nil || hasMore || reservesActionSpace }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let error, !loading {
                Text(error)
                    .font(.caption)
                    .foregroundStyle(ReadingSpace.profileMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if showsAction {
                Group {
                    if loading {
                        loadingStatus
                    } else if error != nil {
                        Button(action: onRetry) {
                            Text("重试")
                                .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                        }
                        .tint(AppTheme.primary)
                    } else if hasMore {
                        Button(action: onMore) {
                            Text("加载更多")
                                .frame(minWidth: AppLayout.minimumTouchTarget, minHeight: AppLayout.minimumTouchTarget)
                        }
                        .tint(AppTheme.primary)
                    } else {
                        Color.clear.frame(height: AppLayout.minimumTouchTarget)
                            .accessibilityHidden(true)
                    }
                }
                .frame(maxWidth: .infinity, minHeight: AppLayout.minimumTouchTarget, alignment: .leading)
                .transition(.identity)
            }
        }
    }

    private var loadingStatus: some View {
        HStack(spacing: 8) {
            Group {
                if reduceMotion {
                    Image(systemName: "hourglass")
                } else {
                    ProgressView().controlSize(.small)
                }
            }
            .accessibilityHidden(true)
            Text(loadingTitle)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(.caption)
        .foregroundStyle(ReadingSpace.profileMuted)
        .multilineTextAlignment(centeredLoadingMinHeight == nil ? .leading : .center)
        .frame(maxWidth: .infinity,
               minHeight: max(AppLayout.minimumTouchTarget, centeredLoadingMinHeight ?? 0),
               alignment: centeredLoadingMinHeight == nil ? .leading : .center)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(loadingTitle)
    }
}
struct SourceThoughtListView: View {
    let anchor: SourceThoughtAnchor
    let label: String
    var isVisible = true
    var emptyMessage: String? = nil
    var initialLoadingMinHeight: CGFloat = 0
    @StateObject private var store = SourcePageStore()
    @State private var cursor = ""
    @State private var attempt = 0
    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            ForEach(Array((store.page?.items ?? []).enumerated()), id: \.element.id) { index, item in
                SourceThoughtRow(item: item, anchor: anchor, label: label).readingSpaceEntrance(index)
            }
            if !store.loading && store.error == nil && store.page?.items.isEmpty == true && store.page?.sync?.complete != false {
                Text(emptyMessage ?? "这一段暂时没有\(label)想法。")
                    .font(.subheadline).foregroundStyle(ReadingSpace.profileMuted)
                    .padding(.vertical, 12)
            }
            SourcePageFooter(
                loading: store.loading, error: store.error, hasMore: store.page?.hasMore == true,
                onRetry: { attempt += 1 }, onMore: { cursor = store.page?.cursor ?? "" },
                centeredLoadingMinHeight: store.page == nil ? initialLoadingMinHeight : nil
            )
            if let page = store.page, let sync = page.sync {
                SourceThoughtSyncDetails(sync: sync, showsStatus: page.items.isEmpty && !sync.complete,
                                         refreshTitle: "更新来源评论", loading: store.loading) {
                    cursor = ""
                    attempt += 1
                }
            }
        }
        // 保留列表身份，切换本站筛选时不丢失已加载页和展开的回复。
        .frame(height: isVisible ? nil : 0, alignment: .top)
        .clipped()
        .opacity(isVisible ? 1 : 0)
        .allowsHitTesting(isVisible)
        .accessibilityHidden(!isVisible)
        .task(id: "\(cursor):\(attempt)") { await store.load(anchor: anchor, cursor: cursor, refresh: attempt > 0) }
    }
}
