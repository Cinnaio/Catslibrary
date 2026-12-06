import UIKit

/// 一起交付当前续读记录及其已解码的封面，页面可直接切换整张卡片。
struct RecentReadingPresentation {
    struct Cover {
        let version: Int64
        let image: UIImage?
    }

    let item: RecentItem
    let cover: Cover?

    @MainActor static var scope: [String] {
        [APIClient.shared.token ?? "", ServerConfig.shared.baseURL?.absoluteString ?? "",
         ContentAccessStore.shared.revision.uuidString]
    }

    @MainActor static func prepare(
        _ item: RecentItem, favoriteVersion: Int64?, coverSize: CGSize?, scale: CGFloat
    ) async throws -> Self {
        guard let coverSize else { return Self(item: item, cover: nil) }
        let captured = scope
        let version: Int64
        if let favoriteVersion {
            version = favoriteVersion
        } else {
            let path = "/api/novels/" + ReaderMediaAPI.pathSegment(item.novelId)
            let detail: NovelResponse? = try? await APIClient.shared.getReader(path, auth: true)
            version = detail?.novel.updatedAt ?? item.updatedAt
        }
        guard !Task.isCancelled, scope == captured else { throw CancellationError() }

        var image: UIImage? = nil
        if let url = APIClient.shared.coverURL(novelId: item.novelId, updatedAt: version) {
            image = await ImageCache.loadThumbnail(for: url, targetSize: coverSize, scale: scale)
        }
        guard !Task.isCancelled, scope == captured else { throw CancellationError() }
        return Self(item: item, cover: Cover(version: version, image: image))
    }
}
