import SwiftUI

/// 环境键与具体页面分开维护，避免页面改动触发全应用的环境依赖重编译。
extension EnvironmentValues {
    @Entry var citationActions = CitationActions()

    /// 仅给服务端允许查阅的作品补充封面版本与章数。
    @Entry var creationBookIndex: [AdminNovelSummary] = []

    @Entry var coverEntranceIndex: Int = 0
}
