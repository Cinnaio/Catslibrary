import SwiftUI

struct RootView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var privacyCoverVisible = false

    private var requiresPrivacyCover: Bool {
        scenePhase != .active && ContentAccessStore.shared.mode == "adult"
    }

    var body: some View {
        let starting = appState.isBooting || appState.preparingDiscovery
        ZStack {
            if !appState.isBooting {
                Group {
                    if appState.requiresLogin {
                        LoginView()
                    } else {
                        MainTabView()
                    }
                }
                .accessibilityHidden(starting)
                .allowsHitTesting(!starting)
            }
            if starting {
                BootView()
                    .transition(.opacity)
            }
        }
        .task(id: appState.preparingDiscovery) {
            guard appState.preparingDiscovery else { return }
            // 缓存命中、空书库或错误都会提前揭开首页，不为慢请求无限等待。
            do { try await Task.sleep(for: .milliseconds(1600)) }
            catch { return }
            appState.finishDiscoveryStartup()
        }
        .accessibilityHidden(requiresPrivacyCover)
        .overlay {
            AppPrivacyCover()
                // 离开前台直接全遮挡；可见状态只为回到前台保留一次柔和退场。
                .opacity(requiresPrivacyCover || privacyCoverVisible ? 1 : 0)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.24), value: privacyCoverVisible)
                .transaction { transaction in
                    if requiresPrivacyCover || reduceMotion {
                        transaction.animation = nil
                        transaction.disablesAnimations = true
                    }
                }
                .allowsHitTesting(requiresPrivacyCover)
                .accessibilityHidden(!requiresPrivacyCover)
        }
        .onChange(of: requiresPrivacyCover, initial: true) { _, required in
            privacyCoverVisible = required
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: starting)
    }
}

/// 磨砂只叠在不透明的品牌底色上，不采样阅读正文或封面。
private struct AppPrivacyCover: View {
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        ZStack {
            AppTheme.canvas

            if !reduceTransparency && contrast != .increased {
                LinearGradient(
                    colors: [AppTheme.surfaceSecondary, AppTheme.primaryLight, AppTheme.canvas],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                )
                Rectangle().fill(.regularMaterial)
            }

            VStack(spacing: 14) {
                BrandMark(size: 56)
                Text("Cat’s Library")
                    .font(.system(.title2, design: .serif))
                    .foregroundStyle(AppTheme.textPrimary)
                Text("内容已隐藏")
                    .font(.footnote)
                    .foregroundStyle(AppTheme.textSecondary)
            }
            .multilineTextAlignment(.center)
            .padding(32)
            .frame(maxWidth: 440)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .ignoresSafeArea()
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Cat’s Library，内容已隐藏")
        .accessibilityIdentifier("privacy.cover")
    }
}

/// 连接页：网站品牌标识、主题画布与真实连接状态。
struct BootView: View {
    var body: some View {
        ZStack {
            AppTheme.canvas.ignoresSafeArea()
            VStack(spacing: 32) {
                VStack(spacing: 16) {
                    BrandMark(size: 80)
                    Text("Cat’s Library")
                        .font(.system(.title, design: .serif))
                        .foregroundStyle(AppTheme.textPrimary)
                        .accessibilityAddTraits(.isHeader)
                    Text("让故事，慢慢展开。")
                        .font(.subheadline)
                        .foregroundStyle(AppTheme.textSecondary)
                }
                HStack(spacing: 10) {
                    ProgressView()
                        .controlSize(.small)
                        .accessibilityHidden(true)
                    Text("正在连接…")
                        .font(.footnote)
                        .foregroundStyle(AppTheme.textSecondary)
                }
                .accessibilityElement(children: .combine)
            }
            .multilineTextAlignment(.center)
            .padding(32)
            .frame(maxWidth: 440)
            .accessibilityIdentifier("session.connecting")
        }
    }
}

/// 启动、登录、关于与隐私遮罩共用部署站点的 Logo，离线时也可直接显示。
struct BrandMark: View {
    var size: CGFloat = 64

    var body: some View {
        Image("SiteLogo")
            .renderingMode(.original)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .clipShape(Circle())
            .accessibilityHidden(true)
    }
}

struct MainTabView: View {
    @Environment(AppState.self) private var appState
    @Environment(\.horizontalSizeClass) private var windowSizeClass
    @State private var local = LocalHome()
    @Environment(\.scenePhase) private var phase
    @State private var selectedTab = "discover"
    var body: some View {
        TabView(selection: $selectedTab) {
            Tab("发现", systemImage: "sparkle.magnifyingglass", value: "discover") {
                Group {
                    if appState.user != nil {
                        HomeView()
                    } else {
                        OfflineShelfView(home: local, page: .discover)
                    }
                }
                .environment(\.horizontalSizeClass, windowSizeClass)
            }
            Tab("书架", systemImage: "books.vertical", value: "shelf") {
                Group {
                    if appState.user != nil {
                        BookshelfView()
                    } else {
                        OfflineShelfView(home: local, page: .shelf)
                    }
                }
                .environment(\.horizontalSizeClass, windowSizeClass)
            }
            if appState.user?.isAdmin == true {
                Tab("助手", systemImage: "bubble.left.and.bubble.right", value: "create") {
                    AdminAIAgentView(isTabRoot: true)
                        .environment(\.horizontalSizeClass, windowSizeClass)
                }
            }
            Tab("我的", systemImage: "person", value: "profile") {
                Group {
                    if appState.user != nil {
                        ProfileView(openBookshelf: { selectedTab = "shelf" })
                    } else {
                        OfflineShelfView(home: local, page: .profile)
                    }
                }
                .environment(\.horizontalSizeClass, windowSizeClass)
            }
        }
        .id(ContentAccessStore.shared.accountRevision)
        .task(id: appState.user?.id) {
            guard appState.user == nil else { return }
            await local.monitor(appState)
        }
        .onChange(of: phase, initial: true) { old, value in
            local.active = value == .active
            if old != value && local.active && appState.sessionRestoreFailed { local.retryOnReturn = true }
        }
        .onChange(of: local.readyToRetry) { _, ready in
            if ready { local.reconnect(appState) }
        }
        .fullScreenCover(item: Binding(get: { LibraryWidgetStore.shared.route }, set: { LibraryWidgetStore.shared.route = $0 })) { route in
            LibraryWidgetDestination(route: route)
        }
        .tabViewStyle(.tabBarOnly)
        // 仅标签栏使用紧凑排列以留在底部，各页面恢复窗口的真实尺寸类别。
        .environment(\.horizontalSizeClass, ReadingSpaceWindowLayout.usesIPadLayout ? .compact : windowSizeClass)
        // 标签和子页面共用应用强调色。
        .tint(AppTheme.primary)
        .toolbarBackground(.visible, for: .tabBar)
        .toolbarBackground(.ultraThinMaterial, for: .tabBar)
        .onChange(of: appState.user?.isAdmin) { _, isAdmin in
            if isAdmin != true, selectedTab == "create" { selectedTab = "discover" }
        }
    }
}
