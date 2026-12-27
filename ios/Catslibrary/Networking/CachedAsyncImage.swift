import SwiftUI
import UIKit
import ImageIO
import CryptoKit
import CatslibraryCore

/// 统一图片缓存（内存 + 磁盘），避免封面在滚动/重访时反复下载。
enum ImageCache {
    /// 保留已解码的缩略图，避免 List 行重建后再次依赖网络或 URLCache 才能显示封面。
    /// NSCache 会在内存紧张时自动淘汰，磁盘 URLCache 仍作为跨启动的第二层缓存。
    static let decodedImageCache: NSCache<NSString, UIImage> = {
        let cache = NSCache<NSString, UIImage>()
        cache.countLimit = 256
        cache.totalCostLimit = 32 * 1024 * 1024
        return cache
    }()

    static let sharedCache: URLCache = {
        // The automatic budget is shared with chapters and reader snapshots.
        URLCache(memoryCapacity: 64 * 1024 * 1024,
                 diskCapacity: Int(CacheStoragePolicy.load().imageBytes),
                 diskPath: "CatslibraryImageCache")
    }()

    static let session: URLSession = {
        let config = URLSessionConfiguration.default
        #if DEBUG && targetEnvironment(simulator)
        VisualAudit.configure(config)
        #endif
        config.urlCache = sharedCache
        config.httpCookieStorage = .shared
        config.httpShouldSetCookies = true
        // Per-request policies below let cover images prefer local URLCache data,
        // while other images continue to follow their response cache directives.
        config.requestCachePolicy = .useProtocolCachePolicy
        config.timeoutIntervalForRequest = 20
        config.timeoutIntervalForResource = 40
        return URLSession(configuration: config)
    }()

    /// 按账号隔离站点封面，授权 Cookie 刷新不会让封面缓存失效。
    /// 其他来源仍按 Cookie 隔离；所有身份信息以摘要写入缓存键。
    static func cacheKey(for url: URL) -> String {
        let token = isAPIURL(url) ? APIClient.shared.imageCacheIdentity : ""
        let cookies = (isAPIURL(url) ? [] : (HTTPCookieStorage.shared.cookies(for: url) ?? []))
            .sorted { $0.name == $1.name ? $0.value < $1.value : $0.name < $1.name }
        let cookieHeader = HTTPCookie.requestHeaderFields(with: cookies)["Cookie"] ?? ""
        let credentials = "\(token)\n\(cookieHeader)"
        let fingerprint = SHA256.hash(data: Data(credentials.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
        return "\(url.absoluteString)|\(fingerprint)"
    }

    static func request(for url: URL) -> URLRequest {
        var request = URLRequest(url: url)
        // Cover images are reused directly from URLCache after their first successful fetch.
        // Cache keys remain partitioned by the credentials used to fetch each image.
        let versionedAvatar = isAPIURL(url) && url.path.hasPrefix("/api/avatar/") && url.query?.hasPrefix("v=") == true
        request.cachePolicy = isCoverURL(url) || versionedAvatar ? .returnCacheDataElseLoad : .useProtocolCachePolicy
        if isAPIURL(url) { request.httpShouldHandleCookies = false }
        if isAPIURL(url), let token = APIClient.shared.token, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        return request
    }

    static func data(for url: URL) async -> Data? {
        await ImageRequestCache.shared.data(for: url)?.data
    }

    static func thumbnailKey(for url: URL?, targetSize: CGSize, scale: CGFloat, preview: Bool = false) -> String {
        let imageKey = url.map { cacheKey(for: $0) } ?? ""
        if preview { return "\(imageKey)-preview" }
        let pixelWidth = Int((targetSize.width * scale).rounded(.up))
        let pixelHeight = Int((targetSize.height * scale).rounded(.up))
        return "\(imageKey)-\(pixelWidth)x\(pixelHeight)"
    }

    static func loadThumbnail(for url: URL, targetSize: CGSize, scale: CGFloat, preview: Bool = false) async -> UIImage? {
        await thumbnail(for: url, targetSize: targetSize, scale: scale, preview: preview)?.image
    }

    static func thumbnail(for url: URL, targetSize: CGSize, scale: CGFloat, preview: Bool) async
        -> (image: UIImage, cached: Bool)? {
        guard !Task.isCancelled else { return nil }
        let key = thumbnailKey(for: url, targetSize: targetSize, scale: scale, preview: preview)
        if let cached = decodedImageCache.object(forKey: key as NSString) { return (cached, true) }
        let maxPixel = preview ? 2400 : max(targetSize.width, targetSize.height) * scale
        guard let result = await ImageRequestCache.shared.data(for: url), !Task.isCancelled,
              let image = downsample(data: result.data, maxPixel: maxPixel), !Task.isCancelled,
              key == thumbnailKey(for: url, targetSize: targetSize, scale: scale, preview: preview) else { return nil }
        let cost = image.cgImage.map { max(1, $0.bytesPerRow * $0.height) } ?? 1
        decodedImageCache.setObject(image, forKey: key as NSString, cost: cost)
        return (image, result.cached)
    }

    private static func downsample(data: Data, maxPixel: CGFloat) -> UIImage? {
        let options = [kCGImageSourceShouldCache: false] as CFDictionary
        guard let source = CGImageSourceCreateWithData(data as CFData, options) else {
            return UIImage(data: data)
        }
        let downsample: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: max(maxPixel, 1),
        ]
        guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, downsample as CFDictionary) else {
            return UIImage(data: data)
        }
        return UIImage(cgImage: cgImage)
    }

    private static func isAPIURL(_ url: URL) -> Bool {
        guard let baseURL = ServerConfig.shared.baseURL,
              let base = URLComponents(url: baseURL, resolvingAgainstBaseURL: false),
              let candidate = URLComponents(url: url, resolvingAgainstBaseURL: false)
        else {
            return false
        }
        return base.scheme?.lowercased() == candidate.scheme?.lowercased()
            && base.host?.lowercased() == candidate.host?.lowercased()
            && base.port == candidate.port
    }

    private static func isCoverURL(_ url: URL) -> Bool {
        isAPIURL(url) && url.path.hasPrefix("/api/cover/")
    }
}

/// 使用实际请求的最终响应来源，避免为了判断磁盘命中再读取一份图片。
private final class ImageFetchMetrics: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var local = false
    var cached: Bool { lock.withLock { local } }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        lock.withLock { local = metrics.transactionMetrics.last?.resourceFetchType == .localCache }
    }
}

/// 合并同一封面的并发请求：列表行被回收时，不让它的取消动作中断其他行正在等待的下载。
private actor ImageRequestCache {
    static let shared = ImageRequestCache()

    typealias Result = (data: Data, cached: Bool)
    private var inFlight: [String: Task<Result?, Never>] = [:]

    func data(for url: URL) async -> Result? {
        let key = ImageCache.cacheKey(for: url)
        if let task = inFlight[key] {
            return await task.value
        }

        let task: Task<Result?, Never> = Task {
            do {
                let metrics = ImageFetchMetrics()
                let (data, response) = try await ImageCache.session.data(for: ImageCache.request(for: url), delegate: metrics)
                if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                    return nil
                }
                return (data, metrics.cached)
            } catch {
                return nil
            }
        }
        inFlight[key] = task
        let data = await task.value
        inFlight[key] = nil
        return data
    }
}

/// 封面预取：限并发（默认 4）并按 URL 去重。
actor CoverPrefetcher {
    static let shared = CoverPrefetcher()

    private var active = 0
    private var queued: [URL] = []
    private var queueHead = 0
    private var seen: Set<String> = []
    private let maxConcurrent = 4
    /// seen 上限：防止长会话分页累积无限增长
    private let seenLimit = 500

    func prefetch(_ items: [Novel]) {
        for novel in items {
            guard let url = APIClient.shared.coverURL(novelId: novel.id, updatedAt: novel.updatedAt) else { continue }
            let key = ImageCache.cacheKey(for: url)
            if seen.count >= seenLimit { seen.removeAll(keepingCapacity: true) }
            guard !seen.contains(key) else { continue }
            seen.insert(key)
            queued.append(url)
        }
        pump()
    }

    private func pump() {
        while active < maxConcurrent, !queued.isEmpty {
            guard queueHead < queued.count else {
                queued.removeAll(keepingCapacity: true)
                queueHead = 0
                break
            }
            let url = queued[queueHead]
            queueHead += 1
            active += 1
            Task {
                _ = await ImageRequestCache.shared.data(for: url)
                active -= 1
                pump()
            }
        }
        if queueHead == queued.count {
            queued.removeAll(keepingCapacity: true)
            queueHead = 0
        }
    }
}

enum CoverFade {
    static let duration = 0.22

    static func delay(index: Int, cached: Bool, reduceMotion: Bool) -> Double? {
        guard !cached, !reduceMotion else { return nil }
        return Double(min(4, max(0, index))) * 0.05
    }
}

extension EnvironmentValues {
    @Entry var coverEntranceIndex: Int = 0
}

/// 带持久缓存的图片加载视图：后台按显示尺寸解码缩略图。
struct CachedAsyncImage<Content: View, Placeholder: View>: View {
    @State private var image: UIImage?
    @State private var loadedKey: String?
    @State private var failedKey: String?
    @State private var pendingKey: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.coverEntranceIndex) private var coverIndex
    @State private var retryToken = 0
    @Environment(\.displayScale) private var displayScale

    let isCover: Bool
    let url: URL?
    let targetSize: CGSize
    let showsRetry: Bool
    let previewTitle: String?
    let preparedImage: UIImage?
    let content: (Image) -> Content
    let placeholder: () -> Placeholder

    init(
        isCover: Bool = false,
        url: URL?,
        targetSize: CGSize = CGSize(width: 120, height: 168),
        showsRetry: Bool = true,
        previewTitle: String? = nil,
        preparedImage: UIImage? = nil,
        @ViewBuilder content: @escaping (Image) -> Content,
        @ViewBuilder placeholder: @escaping () -> Placeholder
    ) {
        self.isCover = isCover
        self.url = url
        self.targetSize = targetSize
        self.showsRetry = showsRetry
        self.previewTitle = previewTitle
        self.preparedImage = preparedImage
        self.content = content
        self.placeholder = placeholder
    }

    var body: some View {
        let key = taskKey
        let loadFailed = failedKey == key
        // 等待当前行自己的完成回调，避免其他行写入内存缓存时抢先显示。
        let cached = preparedImage == nil && loadedKey != key && pendingKey != key
            ? ImageCache.decodedImageCache.object(forKey: key as NSString) : nil
        let displayed = preparedImage ?? (loadedKey == key ? image : nil) ?? cached
        Group {
            if let displayedImage = displayed {
                let image = Image(uiImage: displayedImage)
                if let previewTitle {
                    let accessRevision = ContentAccessStore.shared.revision
                    ImagePreviewButton(
                        image: displayedImage,
                        caption: previewTitle,
                        accessibilityLabel: "放大查看封面：\(previewTitle)",
                        accessRevision: accessRevision
                    ) {
                        content(image)
                    }
                    .id("\(key)-\(accessRevision)")
                    .transition(.opacity)
                } else {
                    content(image).transition(.opacity)
                }
            } else {
                ZStack {
                    if isCover && url != nil && !loadFailed && !reduceMotion {
                        placeholder().paperShimmer()
                    } else {
                        placeholder()
                    }
                    if loadFailed && showsRetry && !(isCover && AppState.shared.readingLocally) {
                        Button {
                            retryToken &+= 1
                        } label: {
                            Label("重试", systemImage: "arrow.clockwise")
                                .font(.caption2.weight(.semibold))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 5)
                                .appMaterialBackground(.thinMaterial, fallback: AppTheme.controlFill, in: Capsule())
                        }
                        .buttonStyle(ScaleButtonStyle(pressedScale: 0.94))
                        .foregroundStyle(AppTheme.textPrimary)
                        .accessibilityLabel("封面加载失败，重试")
                    }
                }
                .transition(.opacity)
            }
        }
        .id(key)
        .task(id: "\(key)-\(retryToken)-\(preparedImage == nil)-\(isCover && AppState.shared.readingLocally)") {
            guard preparedImage == nil else { return }
            guard let url else {
                image = nil
                loadedKey = nil
                pendingKey = nil
                failedKey = nil
                return
            }
            if loadedKey == key, image != nil { return }
            if loadedKey != key {
                image = nil
                loadedKey = nil
            }
            failedKey = nil
            if let cached {
                image = cached
                loadedKey = key
                pendingKey = nil
                return
            }
            pendingKey = key
            let result = await ImageCache.thumbnail(for: url, targetSize: targetSize, scale: displayScale,
                                                    preview: previewTitle != nil)
            guard !Task.isCancelled, key == taskKey else { return }
            guard let result else {
                pendingKey = nil
                failedKey = key
                return
            }
            let delay = CoverFade.delay(index: coverIndex, cached: result.cached, reduceMotion: reduceMotion)
            let animation: Animation? = isCover ? delay.map { .easeOut(duration: CoverFade.duration).delay($0) } : nil
            withAnimation(animation) {
                image = result.image
                loadedKey = key
                pendingKey = nil
            }
        }
    }

    private var taskKey: String {
        ImageCache.thumbnailKey(for: url, targetSize: targetSize, scale: displayScale, preview: previewTitle != nil)
    }
}
